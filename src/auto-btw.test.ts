import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { autoBtwEnabled, resetAutoBtwForTest, setAutoBtw } from './auto-btw'
import * as logModule from './log'
import { AUTO_BTW_FILE } from './paths'
import * as stateStore from './state-store'

const reset = () => { rmSync(AUTO_BTW_FILE, { force: true }); resetAutoBtwForTest() }
beforeEach(reset)
afterEach(reset)

test('开关按群名保存，重启后仍在，关掉只影响那一个群', () => {
  expect(autoBtwEnabled('甲')).toBe(false)
  setAutoBtw('甲', true)
  setAutoBtw('乙', true)
  setAutoBtw('乙', true)
  expect(JSON.parse(readFileSync(AUTO_BTW_FILE, 'utf8'))).toEqual(['乙', '甲'])

  resetAutoBtwForTest()
  expect([autoBtwEnabled('甲'), autoBtwEnabled('乙'), autoBtwEnabled('甲*备注')]).toEqual([true, true, false])
  setAutoBtw('甲', false)
  resetAutoBtwForTest()
  expect([autoBtwEnabled('甲'), autoBtwEnabled('乙')]).toEqual([false, true])
})

test('保存失败时报错，开关保持原样', () => {
  const write = spyOn(stateStore, 'writeJsonStateAtomic').mockImplementation(() => { throw new Error('disk full') })
  try {
    expect(() => setAutoBtw('甲', true)).toThrow('disk full')
    expect(autoBtwEnabled('甲')).toBe(false)
  } finally { write.mockRestore() }
})

test('文件读不出来时记日志并按关闭处理', () => {
  const logged = spyOn(logModule, 'logError').mockImplementation(() => {})
  try {
    for (const broken of ['{', '{"甲":true}', '[1]']) {
      writeFileSync(AUTO_BTW_FILE, broken)
      resetAutoBtwForTest()
      expect(autoBtwEnabled('甲')).toBe(false)
    }
    expect(logged).toHaveBeenCalledTimes(3)
  } finally { logged.mockRestore() }
})
