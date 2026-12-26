import { describe, expect, test } from 'bun:test'
import { existsSync, linkSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  agentNoticeTag,
  agentNoticeText,
  clipNotice,
  extractSendMarkerPaths,
  isLodestarConfigFile,
  normalizeOutboundPath,
  noticeLineText,
  openMarkerTail,
  scanSendMarkerPaths,
  stripAgentNotices,
} from './outbound-markers'
import { CONFIG_FILE } from './paths'

describe('outbound send markers', () => {
  test('timer flush waits for a marker split at any character and forgets an incomplete line', () => {
    let tail = ''
    for (const character of '[[send: /tmp/report[1].pdf]') {
      tail = openMarkerTail(tail + character)
      expect(tail).not.toBe('')
      expect(tail.length).toBeLessThanOrEqual(8)
    }
    expect(openMarkerTail(tail + ']')).toBe('')
    expect(openMarkerTail(tail + '\nnext')).toBe('')
    expect(openMarkerTail('first [[send: /a]] then [[se')).toBe('[[se')
    expect(openMarkerTail('[[ordinary]]')).toBe('')
  })

  test('timer flush waits for a notice tag the same way, also under its former name', () => {
    for (const name of ['notice', 'notify']) {
      let tail = ''
      for (const character of `[[${name}: 测试通过]`) {
        tail = openMarkerTail(tail + character)
        expect(tail).not.toBe('')
        expect(tail.length).toBeLessThanOrEqual(name.length + 4)
      }
      expect(openMarkerTail(tail + ']')).toBe('')
      expect(openMarkerTail(tail + '\nnext')).toBe('')
      expect(openMarkerTail(`done [[send: /a]]\n[[${name.slice(0, 2)}`)).toBe(`[[${name.slice(0, 2)}`)
    }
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

  test('a marker inside a fenced code block is an example, not a delivery', () => {
    const example = '[[send: /tmp/example.png]]'
    for (const text of [
      `\`\`\`\n${example}\n\`\`\``,
      `写法：\n\`\`\`text\n- 单独一行 \`${example}\`\n\`\`\`\n后文`,
      `~~~\n\`\`\`\n${example}\n~~~`,
      `\`\`\`\`md\n\`\`\`\n${example}\n\`\`\`\n\`\`\`\``,
      `\`\`\`\n${example}`,
    ]) expect(extractSendMarkerPaths(text)).toEqual([])
    // 围栏之外照常交付：围栏前后、行内反引号（提示词就是这样写的）、一行写完的三反引号。
    expect(extractSendMarkerPaths([
      '[[send: /tmp/a.png]]', '```', example, '```',
      '`[[send: /tmp/b.png]]` [[send: /tmp/c.png]]', '```[[send: /tmp/d.png]]```', '[[send: /tmp/e.png]]',
    ].join('\n'))).toEqual(['/tmp/a.png', '/tmp/b.png', '/tmp/c.png', '/tmp/d.png', '/tmp/e.png'])
  })

  test('a streamed reply skips the same fenced markers as the whole text, wherever it is split', () => {
    let seed = 11
    const random = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31
    const lines = ['```', '```text', '````', '~~~', 'text', '', '[[send: /q]]', '`[[send: /q]]`', '```[[send: /q]]```', '```[[send: /q]]']
    let skipped = 0
    for (let i = 0; i < 5_000; i++) {
      const full = Array.from({ length: 1 + Math.floor(random() * 10) }, () => lines[Math.floor(random() * lines.length)]).join('\n')
      let acc = ''
      let offset = 0
      const incremental: string[] = []
      for (let pos = 0; pos < full.length;) {
        const step = 1 + Math.floor(random() * 9)
        acc += full.slice(pos, pos + step)
        pos += step
        const res = scanSendMarkerPaths(acc, offset)
        offset = res.nextOffset
        incremental.push(...res.paths)
      }
      const whole = extractSendMarkerPaths(full)
      expect(incremental).toEqual(whole)
      if (whole.length < full.split('[[send:').length - 1) skipped++
    }
    expect(skipped).toBeGreaterThan(1_000)
  })

  test('a long reply full of fenced and delivered markers is scanned in linear time', () => {
    const text = '```\n[[send: /tmp/example.png]]\n```\n[[send: /tmp/real.png]] [[send: /tmp/more.png]]\n'.repeat(5_000)
    const started = performance.now()
    expect(extractSendMarkerPaths(text)).toHaveLength(10_000)
    expect(performance.now() - started).toBeLessThan(500)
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

describe('agent notice tags', () => {
  test('a tag alone on its line gives the notice text, the last one wins', () => {
    expect(agentNoticeText('改完了，测试都过。\n\n[[notice: 测试全部通过]]')).toBe('测试全部通过')
    expect(agentNoticeText('[[notice:先看方案]]\n后来又跑了一遍\n  [[notice： 可以发布了 ]]  \n')).toBe('可以发布了')
    // 提示词把标签写在反引号里，照抄反引号的也算。
    expect(agentNoticeText('完成。\n`[[notice: 已完成]]`')).toBe('已完成')
    expect(agentNoticeText('完成。\r\n[[notice: 已完成]]\r\n')).toBe('已完成')
  })

  test('mentions, code samples, empty and incomplete tags are not requests', () => {
    for (const text of [
      '',
      '没有标签',
      '用 `[[notice: 已完成]]` 就能通知。',
      '说明：[[notice: 已完成]]',
      '[[notice: 已完成]] 之后继续',
      '[[notice: 一]] [[notice: 二]]',
      '```\n[[notice: 已完成]]\n```',
      '```text\n[[notice: 流到一半的围栏]]\n',
      '~~~\n`[[notice: 已完成]]`\n~~~\n后文',
      '[[notice:   ]]',
      '[[notice: 已完成',
      '[[notice: 已完成\n]]',
      '[[noticed: 已完成]]',
      '[[notified: 已完成]]',
      '[[feishu-notify: 已完成]]',
    ]) expect([text, agentNoticeText(text)]).toEqual([text, undefined])
    // 围栏之后的真标签照常生效。
    expect(agentNoticeText('```\n[[notice: 示例]]\n```\n[[notice: 真的完成]]')).toBe('真的完成')
  })

  test('the former name still counts: a resumed conversation copies the tags in its own history', () => {
    expect(agentNoticeText('改完了。\n\n[[notify: 测试全部通过]]')).toBe('测试全部通过')
    expect(agentNoticeText('[[notify: 先看方案]]\n又跑了一遍\n`[[notice： 可以发布了]]`')).toBe('可以发布了')
    expect(agentNoticeText('[[notice: 先看方案]]\n又跑了一遍\n[[notify: 可以发布了]]')).toBe('可以发布了')
    expect(stripAgentNotices('完成。\n\n[[notify: 甲]]\n[[notice: 乙]]\n\n尾注')).toBe('完成。\n\n尾注')
    // 写进卡片的通知框一律用现在的名字。
    expect(agentNoticeTag(agentNoticeText('[[notify: 已完成]]')!)).toBe('[[notice: 已完成]]')
  })

  test('the pushed text is limited to 40 characters, two half-width ones count as one', () => {
    const most = '一二三四五六七八九十甲乙丙'.repeat(3)
    expect([...most]).toHaveLength(39)
    expect(clipNotice(`${most}丁`)).toBe(`${most}丁`)
    expect(clipNotice(`${most}丁戊`)).toBe(`${most}丁…`)
    const english = 'all 1234 tests passed on macOS, '.repeat(3)
    expect(clipNotice(english.slice(0, 80))).toBe(english.slice(0, 80))
    expect(clipNotice(english.slice(0, 81))).toBe(`${english.slice(0, 80)}…`)
    // 按字符截断，不拆开表情。
    expect(clipNotice(`${most}🎉🎉`)).toBe(`${most}🎉…`)
    // 提示词推荐 20 字左右，这个长度不截。
    expect(clipNotice('登录模块已改完并通过全部测试，请验收后发版')).toBe('登录模块已改完并通过全部测试，请验收后发版')
    // 标签里的文字不截，卡片上的通知框要显示全文。
    expect(agentNoticeText(`[[notice: ${most}丁戊]]`)).toBe(`${most}丁戊`)
  })

  test('a notice box is kept as one tag line that reads back as the same text, and nothing else reads as one', () => {
    for (const line of ['[[notice: 已完成]]', '`[[notice： 看 [[这里] ]]`', '[[notice: 数组 a[0]]]', '[[notice: 用 `rs` 续接]]']) {
      const text = agentNoticeText(`正文\n${line}`)!
      expect(text).toBeTruthy()
      expect(noticeLineText(agentNoticeTag(text))).toBe(text)
    }
    for (const text of ['', '正文', '正文\n[[notice: 已完成]]', '[[notice: 已完成]]\n正文', '[[notice: 分成\n两行]]']) {
      expect([text, noticeLineText(text)]).toEqual([text, ''])
    }
  })

  test('the tag line is left out of the shown text, without a doubled blank line, and everything else stays', () => {
    expect(stripAgentNotices('完成。\n\n[[notice: 已完成]]').trim()).toBe('完成。')
    for (const gap of ['\n[[notice: 已完成]]\n\n', '\n\n[[notice: 已完成]]\n', '\n\n`[[notice: 已完成]]`\n\n', '\n\n[[notice: 甲]]\n\n[[notice: 乙]]\n\n']) {
      expect(stripAgentNotices(`完成。${gap}尾注`)).toBe('完成。\n\n尾注')
    }
    expect(stripAgentNotices('完成。\n[[notice: 已完成]]\n尾注')).toBe('完成。\n尾注')
    expect(stripAgentNotices('[[notice: 甲]]\n\n正文')).toBe('正文')
    expect(stripAgentNotices('[[notice: 甲]]\n[[notice: 乙]]')).toBe('')
    for (const text of ['普通正文', '两段\n\n\n之间', '用 `[[notice: 已完成]]` 通知', '```\n[[notice: 已完成]]\n```', '[[send: /tmp/a.png]]']) {
      expect(stripAgentNotices(text)).toBe(text)
    }
  })

  test('a long reply full of tags and code spans is scanned in linear time', () => {
    const text = '`x` [[notice: a\n[[notice: 甲]]\n'.repeat(60_000)
    const started = performance.now()
    expect(agentNoticeText(text)).toBe('甲')
    expect(stripAgentNotices(text)).toBe('`x` [[notice: a\n'.repeat(60_000))
    expect(performance.now() - started).toBeLessThan(1_000)
  })
})
