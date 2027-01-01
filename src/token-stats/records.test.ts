import { describe, expect, test } from 'bun:test'
import { modelPrice } from './pricing'
import { SessionRecords } from './records'
import { costParts, reportPeriod, summarize, TokenCollector } from './report'
import { TpmCounter } from './tpm'

const asOf = new Date(2026, 11, 31, 14).getTime()
const today = new Date(2026, 11, 31).getTime()
const { start } = reportPeriod(asOf)
const stamp = (time: number) => new Date(time).toISOString()
const line = (value: unknown) => Buffer.from(JSON.stringify(value))

describe('local session usage', () => {
  test('Codex counts TTL-only writes exactly once when the next cumulative frame adds their aggregate', () => {
    const account = (counter?: TpmCounter) => {
      const c = new TokenCollector(asOf, counter)
      const p = new SessionRecords('codex', c)
      for (const n of [1, 2, 2]) {
        const usage = {
          input_tokens: n * 200, output_tokens: n * 15, cached_input_tokens: n * 140,
          ...(n === 2 ? { cache_write_input_tokens: n * 40 } : {}),
          cache_write_input_tokens_details: { ttl_12h_tokens: 10 * n, ttl_30m_tokens: 30 * n },
          reasoning_output_tokens: n * 8,
        }
        p.line(line({ type: 'event_msg', timestamp: asOf, payload: { type: 'token_count',
          info: { model: 'gpt-6.3-astra', total_token_usage: usage } } }))
      }
      p.finish()
      return c.finish()
    }
    const report = account()
    expect(summarize(report.rows)).toMatchObject({ total: 430, fresh: 150, requests: 2, reasoning: 16,
      tokens: { input: 40, read: 280, write: 80, output: 30 } })
    expect(report.rows[0].longWrite).toBe(20)
    const tpm = new TpmCounter(asOf)
    account(tpm)
    expect(tpm.snapshot().total).toEqual([150, 150, 150, 150])
  })

  test('30 local dates include the current day, across leap years and month boundaries', () => {
    const { days, start } = reportPeriod(new Date(2024, 2, 1, 0, 0, 1).getTime())
    expect(days).toHaveLength(30)
    expect(days[0]).toBe('2024-02-01')
    expect(days.at(-2)).toBe('2024-02-29')
    expect(days.at(-1)).toBe('2024-03-01')
    expect(new Date(start).getHours()).toBe(0)
    expect(reportPeriod(new Date(2026, 0, 3).getTime()).days[0]).toBe('2025-12-05')
  })

  test('Codex reads deltas across midnight, removes cached input, and does not rebill the parent on fork', () => {
    const c = new TokenCollector(asOf)
    const parser = new SessionRecords('codex', c)
    const u = (input: number, cached: number, output: number, reasoning = 0) => ({
      input_tokens: input, cached_input_tokens: cached, output_tokens: output,
      reasoning_output_tokens: reasoning, total_tokens: input + output,
    })
    const emit = (at: number, total: object | null, last: object | null) => parser.line(line({
      timestamp: stamp(at), type: 'event_msg', payload: { type: 'token_count',
        info: { total_token_usage: total, last_token_usage: last } },
    }))
    parser.line(line({ type: 'session_meta', payload: { id: 'fork', forked_from_id: 'base', timestamp: stamp(start) } }))
    parser.line(line({ type: 'turn_context', payload: { turn_id: 'first', model: 'gpt-6.3-astra' } }))
    // An inherited baseline of 1,000,000 tokens is not a million new input tokens.
    emit(start, u(1_000_100, 730_060, 40, 8), u(100, 60, 40, 8))
    emit(start + 1000, u(1_000_100, 730_060, 40, 8), u(100, 60, 40, 8))
    parser.line(line({ type: 'event_msg', payload: { type: 'token_count', info: null } }))
    emit(today - 1, u(1_000_300, 730_210, 80, 20), null)
    parser.line(line({ type: 'event_msg', payload: { type: 'model_rerouted', to_model: 'gpt-6.2-sol' } }))
    emit(today, u(1_000_500, 730_300, 90, 21), null)
    emit(today + 1, u(15, 0, 9), u(15, 0, 9)) // reset
    emit(asOf + 1, u(50, 0, 10), null)
    parser.finish()
    expect(c.report.rows.map(r => [r.day, r.model, r.input, r.read, r.output, r.reasoning])).toEqual([
      ['2026-12-02', 'gpt-6.3-astra', 40, 60, 40, 8],
      ['2026-12-30', 'gpt-6.3-astra', 50, 150, 40, 12],
      ['2026-12-31', 'gpt-6.2-sol', 125, 90, 19, 1],
    ])
    expect(summarize(c.report.rows).total).toBe(614)
    expect(summarize(c.report.rows).requests).toBe(4)
  })

  test('Codex retains a pre-window baseline, copied turns dedupe, explicitly written tokens are input subsets', () => {
    const c = new TokenCollector(asOf)
    for (let i = 0; i < 2; i++) {
      const parser = new SessionRecords('codex', c)
      parser.line(line({ type: 'turn_context', payload: { model: 'gpt-6.3-astra', turn_id: 'same-turn' } }))
      for (const [at, n] of [[start - 1, 1], [start, 2]]) {
        parser.line(line({ type: 'event_msg', timestamp: stamp(at), payload: { type: 'token_count', info: {
          total_token_usage: { input_tokens: n * 200, cached_input_tokens: n * 60, output_tokens: n * 10,
            cache_write_input_tokens: n * 40, cache_write_input_tokens_details: { ttl_12h_tokens: n * 10 } },
        } } }))
      }
      parser.finish()
    }
    expect(c.report.rows[0]).toMatchObject({ input: 100, read: 60, write: 40, longWrite: 10, output: 10, requests: 1 })
    expect(summarize(c.report.rows).total).toBe(210)
    expect(summarize(c.report.rows).usd).toBeCloseTo((800 + 24 + 300 + 200 + 400) / 1e6, 12)
  })

  test('Claude assistant blocks and copied messages are counted once. The larger final usage includes 1h cache writes', () => {
    const c = new TokenCollector(asOf)
    for (const sessionId of ['main', 'child-copy']) {
      const parser = new SessionRecords('claude', c)
      for (const output_tokens of [2, 100, 100]) {
        parser.line(line({ type: 'assistant', timestamp: stamp(today), sessionId, requestRef: 'request',
          message: { id: 'message', model: 'claude-opus-5-5[1m]', usage: {
            input_tokens: 10, cache_read_input_tokens: 50, cache_creation_input_tokens: 40, output_tokens,
            cache_creation: { ephemeral_5m_input_tokens: 16, ephemeral_1h_input_tokens: 24 },
            output_tokens_details: { thinking_tokens: Math.min(2, output_tokens) },
          } } }))
      }
      parser.finish()
    }
    expect(summarize(c.report.rows)).toMatchObject({ requests: 1, total: 200, reasoning: 2, unpriced: 0 })
    expect(costParts(c.report.rows[0])?.write).toBeCloseTo((16 * 5 + 24 * 8) / 1e6, 12)
    expect(summarize(c.report.rows).usd).toBeCloseTo((40 + 10 + 80 + 192 + 2000) / 1e6, 12)
  })

  test('DSH header and context can switch models. Unknown prices keep usage and never expose raw identifiers', () => {
    const c = new TokenCollector(asOf)
    const p = new SessionRecords('dsh', c)
    const emit = (id: string, time: number, inputTokens = 42) => p.line(line({
      type: 'assistant/message', time, data: { message: { id, content: 'private' },
        usage: { inputTokens, cacheReadTokens: 10, cacheWriteTokens: 2, reasoningTokens: 5, outputTokens: 9 } },
    }))
    p.line(line({ type: 'request/header', data: { header: { config: { model: 'GLM-5.3-Flash' } } } }))
    emit('too-early', start - 1)
    emit('req', start)
    emit('req', start)
    p.line(line({ type: 'request/context', data: { model: '<script>alert("private")</script>' } }))
    emit('second', asOf)
    emit('invalid', today, -1)
    emit('future', asOf + 1)
    p.finish()
    expect(c.report.sources.dsh.skipped).toBe(1)
    expect(c.report.rows).toHaveLength(2)
    expect(summarize(c.report.rows)).toMatchObject({ requests: 2, total: 126, unpriced: 63, reasoning: 10 })
    expect(summarize(c.report.rows).usd).toBeCloseTo((44 * 0.15 + 10 * 0.03 + 9 * 0.5) / 1e6, 12)
    expect(summarize([c.report.rows[1]]).usd).toBeNull()
    expect(JSON.stringify(c.report)).not.toContain('private')
  })

  test('a final Claude block supersedes interim estimates and invalid reasoning leaves billed tokens intact', () => {
    const c = new TokenCollector(asOf)
    const parser = new SessionRecords('claude', c)
    for (const [stop_reason, input_tokens, output_tokens] of [[null, 0, 0], [null, 500, 1], ['end_turn', 25, 8]]) {
      parser.line(line({ type: 'assistant', timestamp: stamp(today), message: { id: 'stream', model: 'glm-5.3',
        stop_reason, usage: { input_tokens, output_tokens, output_tokens_details: { thinking_tokens: 9 } } } }))
    }
    parser.finish()
    expect(summarize(c.report.rows)).toMatchObject({ total: 33, requests: 1, reasoning: null })
    expect(c.report.sources.claude.skipped).toBe(0)
  })

  test('Claude counts separate compaction and advisor usage exactly once, including short and long cache writes', () => {
    const c = new TokenCollector(asOf)
    const main = { type: 'message', input_tokens: 30, output_tokens: 2000, cache_read_input_tokens: 75 }
    const advisor = { type: 'advisor_message', model: 'claude-fable-5-2', input_tokens: 2, output_tokens: 1000,
      cache_read_input_tokens: 300, cache_creation_input_tokens: 20, cache_creation: { ephemeral_1h_input_tokens: 8 } }
    const compact = { type: 'compaction', input_tokens: 12, output_tokens: 45 }
    for (const requestId of ['one', undefined]) {
      const parser = new SessionRecords('claude', c)
      for (const iterations of [[main], [main, advisor, compact]]) {
        parser.line(line({ type: 'assistant', timestamp: stamp(today), requestId, uuid: 'copy',
          message: { id: 'one', model: 'claude-opus-5-6', stop_reason: 'end_turn', usage: { ...main, iterations } } }))
      }
      parser.finish()
    }
    const opus = c.report.rows.filter(row => row.model === 'claude-opus-5-6')
    const fable = c.report.rows.filter(row => row.model === 'claude-fable-5-2')
    expect(summarize(opus).tokens).toEqual({ input: 42, output: 2045, read: 75, write: 0 })
    expect(summarize(fable)).toMatchObject({ requests: 1, tokens: { input: 2, read: 300, write: 20, output: 1000 } })
    expect(summarize(fable).usd).toBeCloseTo((2 * 8 + 300 * .2 + 12 * 10 + 8 * 16 + 1000 * 40) / 1e6, 12)
  })

  test('compaction-only usage survives zero top-level tokens, while inclusive totals and malformed breakdowns are not added twice', () => {
    const c = new TokenCollector(asOf)
    const p = new SessionRecords('claude', c)
    const compact = { type: 'compaction', input_tokens: 500, output_tokens: 15 }
    const push = (id: string, input_tokens: number, output_tokens: number, iterations: unknown[]) => p.line(line({
      type: 'assistant', timestamp: stamp(today), message: { id, model: 'claude-fable-5-2', stop_reason: 'end_turn',
        usage: { input_tokens, output_tokens, iterations } },
    }))
    push('only', 0, 0, [compact])
    push('inclusive', 510, 25, [compact, { type: 'message', input_tokens: 10, output_tokens: 10 }])
    push('inconsistent', 20, 30, [compact, { type: 'message', input_tokens: -1, output_tokens: 30 }])
    p.finish()
    expect(summarize(c.report.rows)).toMatchObject({ requests: 3, tokens: { input: 1030, output: 70 } })
    expect(c.report.sources.claude.skipped).toBe(1)
  })
})

describe('public text API rates', () => {
  test('selects tiers per request, including cached tokens, and matches only known models and variants', () => {
    expect(modelPrice('openai/gpt-6.3-astra', asOf, 272_000).price?.input).toBe(8)
    expect(modelPrice('gpt-6.3-astra', asOf, 272_001).price).toMatchObject({ input: 16, read: 0.8, output: 60 })
    expect(modelPrice('claude-haiku-5-5', asOf, 100_001).price?.output).toBe(2.5)
    expect(modelPrice('anthropic/claude-sonnet-4-5-20250929', asOf, 200).price?.read).toBe(0.3)
    expect(modelPrice('gemini-4-hydrogen-tiered-high', asOf, 12).price?.output).toBe(7.5)
    expect(modelPrice('gemini-4-carbon', asOf, 300_000).price?.read).toBe(0.2)
    expect(modelPrice('gemini-3.8-flash-low', Date.UTC(2026, 11, 30), 20).price?.input).toBe(0.75)
    expect(modelPrice('gemini-3.8-flash-low', Date.UTC(2027, 0, 1), 20).price?.input).toBe(1.5)
    expect(modelPrice('gpt-5.4-mini-custom', asOf, 20).price).toBeNull()
    expect(modelPrice(null, asOf, 20).price).toBeNull()
  })

  test('DeepSeek uses only weekday and time, including weekdays falling on public holidays', () => {
    const price = (day: number, hour: number) => modelPrice('deepseek-flash', Date.UTC(2026, 11, day, hour), 1).price
    expect([0, 1, 3, 4, 6, 9, 10].map(h => price(28, h)?.input)).toEqual([0.15, 0.3, 0.3, 0.15, 0.3, 0.3, 0.15])
    expect(price(27, 2)?.input).toBe(0.15)
    for (const model of ['deepseek-flash', 'deepseek-v4-pro']) {
      const tier = (month: number, day: number, hour: number, minute = 0) =>
        modelPrice(model, Date.UTC(2026, month, day, hour, minute), 10).price?.tier
      expect(tier(9, 1, 2)).toBe('高峰')
      expect(tier(9, 2, 9, 59)).toBe('高峰')
      expect(tier(9, 3, 2)).toBe('低谷')
      expect(tier(9, 4, 6)).toBe('低谷')
      expect(tier(9, 5, 0, 59)).toBe('低谷')
      expect(tier(9, 5, 4)).toBe('低谷')
      expect(modelPrice(model, Date.UTC(2027, 0, 1, 7), 10).price?.tier).toBe('高峰')
    }
  })
})
