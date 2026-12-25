import { expect, test } from 'bun:test'
import { encode } from 'uqr'
import { qrFits, terminalDrawsQr, terminalQr } from './terminal-qr'

const BORDER = 2

/** 把画出来的字符还原成一格一格的深浅，true 是深色。 */
function modules(text: string): boolean[][] {
  return text.split('\n').flatMap(line => {
    const cells = [...line.replace('\x1b[38;5;231;48;5;16m', '').replace('\x1b[0m', '')]
    return [cells.map(cell => cell === ' ' || cell === '▄'), cells.map(cell => cell === ' ' || cell === '▀')]
  })
}

test('the drawing is the QR code itself: black modules on a white margin, whatever the terminal theme', () => {
  const link = `https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH&addons=${'x'.repeat(300)}`
  const qr = terminalQr(link)
  const lines = qr.text.split('\n')
  expect(lines).toHaveLength(qr.rows)
  // 白字黑底写死在每一行里，不跟随终端配色。
  for (const line of lines) {
    expect(line.startsWith('\x1b[38;5;231;48;5;16m')).toBe(true)
    expect(line.endsWith('\x1b[0m')).toBe(true)
  }
  const drawn = modules(qr.text)
  const { data, size } = encode(link, { ecc: 'L', border: BORDER })
  expect(qr.columns).toBe(size)
  expect(drawn.slice(0, size)).toEqual(data)
  expect(data[0]!.every(dark => !dark)).toBe(true)
  expect(data[BORDER]!.slice(BORDER, BORDER + 8)).toEqual([true, true, true, true, true, true, true, false])
})

test('a QR code is only drawn where it comes out square and fits the window', () => {
  expect(terminalDrawsQr({ isTTY: true }, { TERM: 'xterm-256color' }, 'darwin')).toBe(true)
  expect(terminalDrawsQr({ isTTY: false }, { TERM: 'xterm-256color' }, 'linux')).toBe(false)
  expect(terminalDrawsQr({ isTTY: true }, { TERM: 'dumb' }, 'linux')).toBe(false)
  expect(terminalDrawsQr({ isTTY: true }, {}, 'win32')).toBe(false)
  expect(terminalDrawsQr({ isTTY: true }, { WT_SESSION: 'session' }, 'win32')).toBe(true)
  expect(terminalDrawsQr({ isTTY: true }, { TERM_PROGRAM: 'vscode' }, 'win32')).toBe(true)

  const qr = { text: '', columns: 77, rows: 39 }
  expect(qrFits(qr, { columns: 77, rows: 42 })).toBe(true)
  expect(qrFits(qr, { columns: 76, rows: 42 })).toBe(false)
  expect(qrFits(qr, { columns: 77, rows: 41 })).toBe(false)
  expect(qrFits(qr, {})).toBe(false)
})
