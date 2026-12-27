import { expect, test } from 'bun:test'
import { sleepStatus } from './duration'

test('the resting status names the clock time, adds the date on another day and stays short when the length is unknown', () => {
  const at = (month: number, day: number, hour: number, minute: number): number => new Date(2026, month - 1, day, hour, minute).getTime()
  expect(sleepStatus(25 * 60_000, at(12, 27, 14, 10))).toBe('💤 休眠中 · 14:35 继续')
  expect(sleepStatus(5 * 3_600_000, at(12, 27, 22, 5))).toBe('💤 休眠中 · 12-28 03:05 继续')
  expect(sleepStatus(12 * 3_600_000, at(12, 31, 23, 0))).toBe('💤 休眠中 · 01-01 11:00 继续')
  expect(sleepStatus(null)).toBe('💤 休眠中')
})
