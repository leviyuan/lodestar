import { expect, test } from 'bun:test'
import { digest } from './archive'
import { TokenCollector, type TokenEvent } from './report'
import { TpmCounter, TPM_HISTORY_MS } from './tpm'
import { TpmKeys } from './tpm-claims'

const now = Date.now()
const row = (n: number, key: string, frame: string, interim: boolean): TokenEvent => ({
  at: now - n * 123, input: n + 5, write: n % 23, read: n % 11, longWrite: 0,
  output: 12, reasoning: null, model: n % 2 ? 'claude-opus-5-6' : 'private-secret',
  keyDigest: digest(key), frameDigest: digest(frame), interim,
})

test('dense request slots match independent collector sets through alias chains, expiry and late terminal frames', () => {
  const keys = new TpmKeys()
  const all = Array.from({ length: 12_000 }, (_, n) => row(n, 'req' + n, 'frame' + n, n % 7 === 0))
  for (let n = 0; n < 5000; n++) {
    all.push(row(n, 'req' + (n % 1100), 'frame' + n, n % 5 === 0))
    all.push(row(n, 'copy' + n, 'frame' + n, false))
    all.push(row(n + 1, 'copy' + n, 'next' + n, false))
  }
  for (const shift of [0, 30_000, 300_000, TPM_HISTORY_MS - 450_000, -10_000]) {
    const reference = new TpmCounter(now + shift), indexed = new TpmCounter(now + shift)
    const a = new TokenCollector(reference.asOf, reference)
    const b = new TokenCollector(indexed.asOf, indexed, undefined, keys.fresh())
    for (const event of all.reverse()) {
      a.add('claude', event)
      b.add('claude', event)
    }
    a.finish()
    b.finish()
    expect(indexed.snapshot()).toEqual(reference.snapshot())
  }
})

test('per-scan flags do not leak between two counters sharing the same growing key index', () => {
  const keys = new TpmKeys()
  const first = keys.fresh(), second = keys.fresh()
  for (let n = 0; n < 6000; n++) {
    const event = row(n, 'k' + n, 'f' + n, false)
    const check = (c: typeof first) => c.claim(event, event.keyDigest!, event.frameDigest, false)
    if (check(first) || check(second) || !check(second) || !check(first)) throw new Error('inconsistent claims')
  }
  const empty = keys.fresh()
  expect(empty.has(digest('k1'))).toBe(false)
  expect(first.has(digest('k1'))).toBe(true)
})
