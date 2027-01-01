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

const scan: Scan = async asOf => history(asOf).report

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

/** 手动推进刷新时钟，飞书写入可以跨过任意多个周期。 */
function progressClock() {
  let callback: (() => void) | undefined
  const schedule = (tick: () => void, delay: number, interval: number) => {
    expect(delay).toBe(5000)
    expect(interval).toBe(1000)
    callback = tick
    return () => { callback = undefined }
  }
  const tick = async () => {
    callback?.()
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  return { schedule, tick, get running() { return !!callback } }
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
  for (const name of ['输入', '输出', '缓存']) expect(initial).toContain(`aria-label="${name}"`)
  expect(initial.match(/type="checkbox" name="category"/g)).toHaveLength(3)
  expect(initial).toContain('新增 Token <b>897</b>')
  expect(initial).toContain('tps 只计输出')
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

test('fast delivery skips progress and sends one result card only after the HTML is confirmed', async () => {
  const { cards, files, messages, deps } = harness()
  const send = deps.sendHtmlFile
  deps.sendHtmlFile = async (...args) => {
    expect(cards).toHaveLength(0)
    await send(...args)
  }
  expect(await deliverTokenStats('p2p', scan, deps)).toBe('complete')
  expect(cards).toHaveLength(1)
  expect(cards[0].schema).toBe('2.0')
  expect(cards[0].config.update_multi).toBe(true)
  expect(JSON.stringify(cards.at(-1))).toContain('Token 统计完成')
  expect(JSON.stringify(cards.at(-1))).toContain('1,055 Tokens')
  expect(JSON.stringify(cards.at(-1))).toContain('输入 333 · 输出 55 · 缓存 667')
  expect(JSON.stringify(cards.at(-1))).toContain('新增用量 388 Tokens（输入 + 输出）')
  expect(JSON.stringify(cards.at(-1))).toContain('tps 只计输出')
  expect(JSON.stringify(cards.at(-1))).toContain('未找到历史目录 · Claude、DeepSeek Harness、Antigravity')
  expect(JSON.stringify(cards.at(-1))).not.toContain('部分历史 MISS')
  expect(cards.at(-1).header.template).toBe('green')
  expect(messages).toHaveLength(0)
  expect(files).toHaveLength(1)
  expect(files[0].filename).toMatch(/^Lodestar-Tokens-\d{4}-\d\d-\d\d_\d{4}-\d\d-\d\d\.html$/)
  expect(files[0].html).toContain('<!doctype html>')
})

test('slow scans rotate one compact indicator through upload, skipping frames while a write is pending', async () => {
  const { cards, files, deps } = harness()
  const clock = progressClock()
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const update = deps.updateCardFailFast
  let writes = 0
  deps.updateCardFailFast = async (...args) => { writes++; await pending; await update(...args) }
  const slow: Scan = async at => {
    expect(cards).toHaveLength(0)
    await clock.tick()
    expect(cards).toHaveLength(1)
    await clock.tick()
    await clock.tick()
    await clock.tick()
    expect(writes).toBe(1)
    expect(cards).toHaveLength(1)
    release()
    await clock.tick()
    expect(cards).toHaveLength(2)
    await clock.tick()
    return history(at).report
  }
  const send = deps.sendHtmlFile
  deps.sendHtmlFile = async (...args) => {
    await clock.tick()
    await clock.tick()
    expect(cards.map(card => card.body.elements[0].text.content)).toEqual(
      ['◐', '◓', '◑', '◒', '◐'].map(frame => frame + ' Token 统计中'))
    for (const card of cards) {
      expect(card.header).toBeUndefined()
      expect(card.config).toEqual({ update_multi: true, summary: { content: 'Token 统计中' } })
      expect(card.body.elements).toHaveLength(1)
      expect(JSON.stringify(card)).not.toMatch(/▰|▱|历史|复用|文件|发送|HTML|[0-9]+ 天|%/)
    }
    await send(...args)
  }
  expect(await deliverTokenStats('p2p', slow, deps, clock.schedule)).toBe('complete')
  expect(clock.running).toBe(false)
  await clock.tick()
  expect(cards).toHaveLength(6)
  expect(cards.at(-1).header.template).toBe('green')
  expect(JSON.stringify(cards.at(-1))).not.toContain('统计中')
  expect(files).toHaveLength(1)
})

test('a rejected animation update stops further ticks but still closes the original card', async () => {
  const { cards, files, deps, messages } = harness()
  const clock = progressClock()
  let attempts = 0
  deps.updateCardFailFast = async () => { attempts++; throw new Error('unavailable') }
  const slow: Scan = async at => {
    await clock.tick()
    await clock.tick()
    expect(clock.running).toBe(false)
    await clock.tick()
    return history(at).report
  }
  expect(await deliverTokenStats('p2p', slow, deps, clock.schedule)).toBe('complete')
  expect(attempts).toBe(1)
  expect(cards).toHaveLength(2)
  expect(cards.at(-1).header.template).toBe('green')
  expect(files).toHaveLength(1)
  expect(messages).toHaveLength(0)
})

test('a slow start or upload can open the card without file counts, and failure stops all further updates', async () => {
  for (const phase of ['start', 'upload']) {
    const { cards, deps } = harness()
    const clock = progressClock()
    const run: Scan = async at => {
      if (phase === 'start') await clock.tick()
      return history(at).report
    }
    deps.sendHtmlFile = async () => { await clock.tick(); throw new Error('upload rejected') }
    expect(await deliverTokenStats('p2p', run, deps, clock.schedule)).toBe('retry')
    expect(clock.running).toBe(false)
    expect(cards).toHaveLength(phase === 'start' ? 3 : 2)
    expect(JSON.stringify(cards.at(-2))).toContain('Token 统计中')
    expect(JSON.stringify(cards.at(-1))).not.toContain('统计中')
    expect(JSON.stringify(cards.at(-1))).toContain('upload rejected')
    expect(JSON.stringify(cards)).not.toMatch(/▰|▱|统计完成/)
  }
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

test('a lost result card, progress card or final patch still yields a single file and a text receipt', async () => {
  for (const lost of ['fast', 'first', 'final']) {
    const { files, deps, messages } = harness()
    const clock = progressClock()
    if (lost !== 'final') deps.sendCard = async () => null
    else deps.updateCard = async () => { throw new Error('recalled') }
    const run: Scan = async at => {
      if (lost !== 'fast') await clock.tick()
      return scan(at)
    }
    expect(await deliverTokenStats('p2p', run, deps, clock.schedule)).toBe('complete')
    expect(clock.running).toBe(false)
    expect(files).toHaveLength(1)
    expect(messages.at(-1)).toContain('Token 统计完成')
  }
})

test('a late failure to open the progress card only sends the final receipt once delivery has settled', async () => {
  for (const failed of [false, true]) {
    const { files, messages, deps } = harness()
    const clock = progressClock()
    let finishScan!: () => void, failCard!: () => void
    const run: Scan = at => new Promise(resolve => { finishScan = () => resolve(history(at).report) })
    deps.sendCard = () => new Promise(resolve => { failCard = () => resolve(null) })
    if (failed) deps.sendHtmlFile = async () => { throw new Error('upload rejected') }
    const pending = deliverTokenStats('p2p', run, deps, clock.schedule)
    await clock.tick()
    finishScan()
    await clock.tick()
    expect(clock.running).toBe(false)
    expect(files).toHaveLength(failed ? 0 : 1)
    failCard()
    expect(await pending).toBe(failed ? 'retry' : 'complete')
    expect(messages).toHaveLength(1)
    expect(messages[0]).toContain(failed ? '统计失败' : '统计完成')
  }
})

test('admission releases chat while a progress patch is in flight and dedupes clicks from other panels until final delivery', async () => {
  const { cards, files, deps } = harness()
  const actor = new PerKeyActor()
  const tracked: Promise<unknown>[] = []
  let release!: () => void, started!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const scanning = new Promise<void>(resolve => { started = resolve })
  const clock = progressClock()
  const slow: Scan = async at => {
    await clock.tick()
    await clock.tick()
    return history(at).report
  }
  const original = deps.updateCardFailFast
  deps.updateCardFailFast = async (...args) => { started(); await pending; await original(...args) }
  const runtime = createCardActionAdmission<{ done: Promise<ActionCompletion> }, string>({
    actor, deduper: new ActionDeduper(), scope: () => 'p2p', afterAck: async () => {},
    execute: async () => ({ done: deliverTokenStats('p2p', slow, deps, clock.schedule) }),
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
