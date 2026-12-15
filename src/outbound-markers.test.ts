import { describe, expect, test } from 'bun:test'
import { existsSync, linkSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { extractSendMarkerPaths, isLodestarConfigFile, normalizeOutboundPath, scanSendMarkerPaths, sendMarkerTail } from './outbound-markers'
import { CONFIG_FILE } from './paths'

describe('outbound send markers', () => {
  test('timer flush waits for a marker split at any character and forgets an incomplete line', () => {
    let tail = ''
    for (const character of '[[send: /tmp/report[1].pdf]') {
      tail = sendMarkerTail(tail + character)
      expect(tail).not.toBe('')
      expect(tail.length).toBeLessThanOrEqual(8)
    }
    expect(sendMarkerTail(tail + ']')).toBe('')
    expect(sendMarkerTail(tail + '\nnext')).toBe('')
    expect(sendMarkerTail('first [[send: /a]] then [[se')).toBe('[[se')
    expect(sendMarkerTail('[[ordinary]]')).toBe('')
  })

  test('extracts paths that contain square brackets', () => {
    const text = '[[send: /home/leviyuan/mmo[avatar]/client/assets/avatar_demo/avatar_contact_sheet.png]]'

    expect(extractSendMarkerPaths(text)).toEqual([
      '/home/leviyuan/mmo[avatar]/client/assets/avatar_demo/avatar_contact_sheet.png',
    ])
  })

  test('extracts multiple markers and trims marker padding', () => {
    const text = [
      'first [[send:  /tmp/a.png  ]]',
      'second [[send: /tmp/out[1].jpg]]',
    ].join('\n')

    expect(extractSendMarkerPaths(text)).toEqual([
      '/tmp/a.png',
      '/tmp/out[1].jpg',
    ])
  })

  test('does not match markers split across lines', () => {
    expect(extractSendMarkerPaths('[[send: /tmp/a.png\n]]')).toEqual([])
  })

  test('trims tabs and spaces around the path and ignores empty markers', () => {
    expect(extractSendMarkerPaths('[[send:\t /tmp/a b.png \t]] [[send:   ]] [[send:/tmp/c.png]]')).toEqual([
      '/tmp/a b.png',
      '/tmp/c.png',
    ])
  })

  test('an unterminated marker followed by blanks is scanned in linear time', () => {
    // Runs on the whole accumulated reply for every streamed delta. The former pattern
    // needed over ten seconds for a few thousand blanks and froze the daemon.
    const text = `x [[send:${' '.repeat(200_000)}\nrest [[send: /tmp/after.png]]`
    const started = performance.now()
    expect(extractSendMarkerPaths(text)).toEqual(['/tmp/after.png'])
    expect(performance.now() - started).toBeLessThan(500)
  })

  test('a line of many unterminated markers is scanned in linear time', () => {
    // The lazy regex rescanned the rest of the line for each marker: 140 KB took over a second.
    const text = `${'[[send:'.repeat(20_000)}\n[[send: /tmp/after.png]]`
    const started = performance.now()
    expect(extractSendMarkerPaths(text)).toEqual(['/tmp/after.png'])
    expect(performance.now() - started).toBeLessThan(500)
  })

  test('matches exactly what the original regex matched', () => {
    let seed = 7
    const random = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31
    const tokens = ['[[send:', ']]', ']', '[', '\n', ' ', 'a', '[[', 'send:', '\t']
    for (let i = 0; i < 20_000; i++) {
      const text = Array.from({ length: 1 + Math.floor(random() * 14) }, () => tokens[Math.floor(random() * tokens.length)]).join('')
      const expected = [...text.matchAll(/\[\[send:([^\n]*?)\]\]/g)].map(match => match[1]!.trim()).filter(Boolean)
      expect(extractSendMarkerPaths(text)).toEqual(expected)
    }
  })

  test('incrementally scans streamed deltas, firing immediately on closing ]] without re-emitting earlier markers', () => {
    const chunks = [
      'Here is your code:\n[[send: /tmp/card-share-qr',
      '.png]',
      ']',
      '\nBackground watcher still running...\n[[send: /tmp/unclosed',
      '\nNext file: [[send: /tmp/out[2].png]] trailing',
    ]
    let acc = ''
    let offset = 0
    const seenPerChunk: string[][] = []
    for (const chunk of chunks) {
      acc += chunk
      const res = scanSendMarkerPaths(acc, offset)
      offset = res.nextOffset
      seenPerChunk.push(res.paths)
    }
    expect(seenPerChunk).toEqual([
      [],
      [],
      ['/tmp/card-share-qr.png'],
      [],
      ['/tmp/out[2].png'],
    ])
  })

  test('incremental chunk scanning matches full extraction across arbitrary chunk splits', () => {
    let seed = 42
    const random = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31
    const tokens = ['[[send:', ']]', ']', '[', '\n', ' ', 'a', '/tmp/q.png', '[[', 'send:', '\t']
    for (let i = 0; i < 5_000; i++) {
      const full = Array.from({ length: 1 + Math.floor(random() * 16) }, () => tokens[Math.floor(random() * tokens.length)]).join('')
      let acc = ''
      let offset = 0
      const incremental: string[] = []
      for (let pos = 0; pos < full.length;) {
        const step = 1 + Math.floor(random() * 5)
        acc += full.slice(pos, pos + step)
        pos += step
        const res = scanSendMarkerPaths(acc, offset)
        offset = res.nextOffset
        incremental.push(...res.paths)
      }
      expect(incremental).toEqual(extractSendMarkerPaths(full))
    }
  })
})

describe('normalizeOutboundPath', () => {
  test('win32: rewrites MSYS drive prefix to native path', () => {
    expect(normalizeOutboundPath('/c/Users/maoxiandao2/winctl_screen.jpg', 'win32'))
      .toBe('C:\\Users\\maoxiandao2\\winctl_screen.jpg')
    expect(normalizeOutboundPath('/d/projects/a/b.png', 'win32'))
      .toBe('D:\\projects\\a\\b.png')
  })

  test('win32: leaves native Windows paths untouched', () => {
    expect(normalizeOutboundPath('C:\\Users\\a\\x.jpg', 'win32')).toBe('C:\\Users\\a\\x.jpg')
    expect(normalizeOutboundPath('C:/Users/a/x.jpg', 'win32')).toBe('C:/Users/a/x.jpg')
  })

  test('win32: leaves non-drive POSIX absolutes untouched', () => {
    expect(normalizeOutboundPath('/home/a/x.jpg', 'win32')).toBe('/home/a/x.jpg')
    expect(normalizeOutboundPath('/tmp/a', 'win32')).toBe('/tmp/a')
    expect(normalizeOutboundPath('/usr/bin/x', 'win32')).toBe('/usr/bin/x')
  })

  test('non-win32: no-op even for MSYS-looking paths', () => {
    expect(normalizeOutboundPath('/c/Users/a/x.jpg', 'linux')).toBe('/c/Users/a/x.jpg')
    expect(normalizeOutboundPath('/c/Users/a/x.jpg', 'darwin')).toBe('/c/Users/a/x.jpg')
  })
})

describe('isLodestarConfigFile', () => {
  test('matches the config file itself and every other way to reach the same file', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'lodestar-config-match-')))
    try {
      const config = join(root, 'config.toml')
      writeFileSync(config, '[feishu]\napp_secret = "secret"\n')
      const other = join(root, 'notes.toml')
      writeFileSync(other, 'x = 1\n')
      symlinkSync(config, join(root, 'link.toml'))
      symlinkSync(root, join(root, 'dir-link'))
      linkSync(config, join(root, 'hard.toml'))
      expect(isLodestarConfigFile(config, config)).toBe(true)
      expect(isLodestarConfigFile(join(root, 'link.toml'), config)).toBe(true)
      expect(isLodestarConfigFile(join(root, 'dir-link', 'config.toml'), config)).toBe(true)
      expect(isLodestarConfigFile(join(root, 'hard.toml'), config)).toBe(true)
      // A case-insensitive file system (macOS, Windows) reaches the same file with another spelling.
      const upper = join(root, 'CONFIG.toml')
      expect(isLodestarConfigFile(upper, config)).toBe(existsSync(upper))
      // A symlink to the config, given as the config location, still compares by the file it points to.
      expect(isLodestarConfigFile(config, join(root, 'link.toml'))).toBe(true)

      expect(isLodestarConfigFile(other, config)).toBe(false)
      expect(isLodestarConfigFile(root, config)).toBe(false)
      expect(isLodestarConfigFile(join(root, 'missing.toml'), config)).toBe(false)
      expect(isLodestarConfigFile(other, join(root, 'no-config.toml'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('defaults to the config file the daemon reads (LODESTAR_CONFIG in tests)', () => {
    expect(CONFIG_FILE).toBe(process.env.LODESTAR_CONFIG!)
    expect(isLodestarConfigFile(CONFIG_FILE)).toBe(true)
  })
})
