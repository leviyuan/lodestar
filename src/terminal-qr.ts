/** 在终端里画二维码。 */
import { renderUnicodeCompact } from 'uqr'

export interface TerminalQr {
  text: string
  columns: number
  rows: number
}

/** 一个字符画左右一格、上下两格。颜色写死为 256 色里的纯白和纯黑：跟随终端配色时，浅色主题会画成反色，扫不出来。 */
export function terminalQr(content: string): TerminalQr {
  const lines = renderUnicodeCompact(content, { ecc: 'L', border: 2 }).split('\n')
  return {
    text: lines.map(line => `\x1b[38;5;231;48;5;16m${line}\x1b[0m`).join('\n'),
    columns: lines[0]!.length,
    rows: lines.length,
  }
}

/** 这个终端能不能画二维码。旧版 Windows 控制台在中文环境里把方块字符画成两格宽，二维码会变形，
 * Windows 上只在 Windows Terminal 和 VS Code 里画。 */
export function terminalDrawsQr(
  out: { isTTY?: boolean }, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
): boolean {
  if (!out.isTTY || env.TERM === 'dumb') return false
  return platform !== 'win32' || !!env.WT_SESSION || env.TERM_PROGRAM === 'vscode'
}

/** 二维码要整个留在窗口里才扫得出来，下面再留 3 行给光标和提示。 */
export function qrFits(qr: TerminalQr, out: { columns?: number; rows?: number }): boolean {
  return (out.columns ?? 0) >= qr.columns && (out.rows ?? 0) >= qr.rows + 3
}
