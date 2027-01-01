import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  keepUnreadableState, takeUnreadableStateNotices, writeExecutableFileAtomic, writeJsonCacheAtomic, writeJsonStateAtomic,
  writeStateFileAtomic,
} from './state-store'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function target(name: string): string {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-state-'))
  roots.push(root)
  return join(root, 'nested', name)
}

describe('atomic state store', () => {
  test('replaces a state snapshot without leaving sibling temp files', () => {
    const file = target('state.json')
    writeJsonStateAtomic(file, { version: 1 })
    writeJsonStateAtomic(file, { version: 2 })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 2 })
    expect(readdirSync(join(file, '..'))).toEqual(['state.json'])
  })

  test('creates private state files on unix', () => {
    const file = target('state.txt')
    writeStateFileAtomic(file, 'ok\n')
    expect(readFileSync(file, 'utf8')).toBe('ok\n')
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  test('creates private executable files on unix', () => {
    const file = target('command')
    writeExecutableFileAtomic(file, '#!/bin/sh\nexit 0\n')
    expect(readFileSync(file, 'utf8')).toContain('#!/bin/sh')
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o700)
  })

  test('without createParent a removed directory is reported, not recreated', () => {
    // An update lock removed by another updater must not reappear under a late write.
    const file = target('pid')
    let error: unknown
    try { writeStateFileAtomic(file, '1', { createParent: false }) } catch (caught) { error = caught }
    expect((error as NodeJS.ErrnoException).code).toBe('ENOENT')
    expect(existsSync(join(file, '..'))).toBe(false)
  })

  test('keeps a requested file mode instead of the private default', () => {
    const file = target('config.toml')
    writeStateFileAtomic(file, 'model = "x"\n', { mode: 0o644 })
    expect(readFileSync(file, 'utf8')).toBe('model = "x"\n')
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o644)
  })

  describe('a state file that exists but cannot be read', () => {
    const damaged = (content = '{"项目":"oc_1"') => {
      const file = target('map.json')
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, content)
      return file
    }
    const kept = (file: string) => readdirSync(dirname(file)).filter(name => name.startsWith('map.json.unreadable-'))
    test('rebuildable cache writes retain privacy, atomic replacement and damaged originals', () => {
      const file = damaged('broken')
      keepUnreadableState(file, new Error('invalid cache'))
      writeJsonCacheAtomic(file, { version: 1 })
      writeJsonCacheAtomic(file, { version: 2 })
      expect(kept(file)).toHaveLength(1)
      expect(readFileSync(join(dirname(file), kept(file)[0]), 'utf8')).toBe('broken')
      expect(readFileSync(file, 'utf8')).toBe('{"version":2}\n')
      expect(readdirSync(dirname(file))).toHaveLength(2)
      if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    })
    // 同一进程里别的测试文件也会读坏掉的状态文件，留下的说明不算在这里。
    beforeEach(() => { takeUnreadableStateNotices() })

    test('is moved aside before the first write and explained once', () => {
      const file = damaged()
      keepUnreadableState(file, new SyntaxError('Unexpected token, "other-project oc_1" is not valid JSON'), '各项目绑定的群')
      // A second load of the same file must not announce or move it again.
      keepUnreadableState(file, new SyntaxError('Unexpected token, "other-project oc_1" is not valid JSON'), '各项目绑定的群')
      // Untouched until something has to be saved: a restart may still read it.
      expect(readFileSync(file, 'utf8')).toBe('{"项目":"oc_1"')

      writeJsonStateAtomic(file, { 新项目: 'oc_2' })
      writeJsonStateAtomic(file, { 新项目: 'oc_3' })
      expect(kept(file)).toHaveLength(1)
      expect(readFileSync(join(dirname(file), kept(file)[0]!), 'utf8')).toBe('{"项目":"oc_1"')
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ 新项目: 'oc_3' })

      const notices = takeUnreadableStateNotices()
      expect(notices).toHaveLength(1)
      expect(notices[0]).toContain('读不出各项目绑定的群（内容不是合法的 JSON）')
      expect(notices[0]).toContain(kept(file)[0]!)
      expect(notices[0]).not.toContain(dirname(file))
      expect(takeUnreadableStateNotices()).toEqual([])
    })

    test('without a user-facing name is kept silently, and one removed meanwhile does not block saving', () => {
      const silent = damaged(), gone = damaged()
      keepUnreadableState(silent, new Error('bad shape'))
      keepUnreadableState(gone, new Error('bad shape'))
      rmSync(gone)
      writeJsonStateAtomic(silent, {})
      writeJsonStateAtomic(gone, {})
      expect([kept(silent).length, kept(gone).length]).toEqual([1, 0])
      expect(readFileSync(gone, 'utf8')).toBe('{}\n')
      expect(takeUnreadableStateNotices()).toEqual([])
    })

    test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('is never overwritten when it cannot be moved aside', () => {
      const file = damaged()
      keepUnreadableState(file, new Error('bad shape'))
      chmodSync(dirname(file), 0o500)
      try { expect(() => writeJsonStateAtomic(file, {})).toThrow() }
      finally { chmodSync(dirname(file), 0o700) }
      expect(readFileSync(file, 'utf8')).toBe('{"项目":"oc_1"')
      // The next write still keeps it.
      writeJsonStateAtomic(file, {})
      expect(kept(file)).toHaveLength(1)
    })
  })
})
