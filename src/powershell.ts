/** 调用 Windows 自带 PowerShell（5.1）的共同约定，系统代理、进程核对和主机信息都走这里。
 *
 * 用到会话里还没有的命令时（`New-Object`、`Get-Process`、`Get-CimInstance`、`ConvertTo-Json` 都算），
 * PowerShell 会逐个分析已安装的模块来找它在哪。分析结果由后台线程过一阵才写进缓存，而这里的进程
 * 用完就退出，等不到那时候：缓存缺失或失效（新账号、装过模块、改过时区）后每一次都从头分析，
 * 模块多的机器实测要 20 秒，超过各处的时限。所以脚本一律关掉自动查找，只用 .NET 类型和内置命令；
 * 误用了需要查找的命令会当场报错，不会悄悄变慢。 */
const PRELUDE = `$PSModuleAutoLoadingPreference = 'None'
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
`

/** `powershell.exe` 的完整参数。输出固定为 UTF-8，默认的系统代码页会让中文路径变成乱码；
 * 调用方须带 `windowsHide: true`，脚本才有自己的控制台，改编码不影响用户的终端。 */
export function powershellArgs(script: string): string[] {
  return ['-NoProfile', '-NonInteractive', '-Command', PRELUDE + script]
}

/** 只有 `Add-Type` 这类没有 .NET 替代写法的命令才需要：按完整路径加载它所在的模块，不经过查找。 */
export const IMPORT_UTILITY_MODULE = `Import-Module "$PSHOME\\Modules\\Microsoft.PowerShell.Utility\\Microsoft.PowerShell.Utility.psd1"
`

/** 平时半秒内答完，刚开机或杀毒软件扫描时要几秒。 */
export const POWERSHELL_TIMEOUT_MS = 10_000

/** child_process 的 message 带着整段脚本：用户看不懂，日志也会按脚本里的字样归错类，所以只取原因。 */
export function powershellFailure(error: unknown): string {
  const { killed, code, stderr, message } = error as { killed?: boolean; code?: unknown; stderr?: unknown; message?: string }
  if (killed || code === 'ETIMEDOUT') return `超时，${POWERSHELL_TIMEOUT_MS / 1000} 秒内没有响应`
  const reason = typeof stderr === 'string' ? stderr.trim().split(/\r?\n/, 1)[0] : ''
  if (reason) return reason
  return message?.startsWith('Command failed') ? 'PowerShell 异常退出' : message || String(error)
}
