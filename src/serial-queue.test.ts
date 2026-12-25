import { expect, test } from 'bun:test'
import { SerialQueue } from './serial-queue'

test('work runs one at a time in order, and a failure does not hold up the next', async () => {
  const queue = new SerialQueue()
  const events: string[] = []
  const step = (name: string, fail = false) => queue.run(async () => {
    events.push(`${name} starts`)
    await Promise.resolve()
    events.push(`${name} ends`)
    if (fail) throw new Error(`${name} failed`)
    return name
  })
  const results = await Promise.allSettled([step('first'), step('second', true), step('third')])
  expect(events).toEqual(['first starts', 'first ends', 'second starts', 'second ends', 'third starts', 'third ends'])
  expect(results.map(result => result.status === 'fulfilled' ? result.value : result.reason.message)).toEqual(['first', 'second failed', 'third'])
})

test('cancelling waiting work ends it at once, never runs it and lets nothing overtake the work in progress', async () => {
  const queue = new SerialQueue()
  const started: string[] = []
  let finish!: () => void
  const running = queue.run(() => new Promise<void>(resolve => { started.push('running'); finish = resolve }))
  const controller = new AbortController()
  const cancelled = queue.run(async () => { started.push('cancelled') }, controller.signal)
  const next = queue.run(async () => { started.push('next') })
  controller.abort(new DOMException('stopped', 'AbortError'))
  expect(await cancelled.then(() => 'ran', error => error.message)).toBe('stopped')
  const late = queue.run(async () => { started.push('late') }, controller.signal)
  expect(await late.then(() => 'ran', error => error.message)).toBe('stopped')
  expect(started).toEqual(['running'])
  finish()
  await Promise.all([running, next])
  expect(started).toEqual(['running', 'next'])
})
