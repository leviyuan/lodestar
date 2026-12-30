import { logError } from './log'
import type { HostCommand } from './sysinfo'

export interface SwapInfo {
  /** 交换空间或分页文件，已用/总量都为零表示系统当前没有分配。 */
  usage: { usedBytes: number; totalBytes: number } | null
  /** Windows 的 paging 包括映射文件，另两端只计交换空间的换入、换出。 */
  rates: { kind: 'swap' | 'paging'; inBytesPerSec: number; outBytesPerSec: number } | null
  errors: string[]
}

export function pageRates(
  kind: 'swap' | 'paging', inPages: number, outPages: number, pageSize: number, elapsedMs: number,
): NonNullable<SwapInfo['rates']> {
  if (![inPages, outPages, pageSize].every(Number.isSafeInteger) || inPages < 0 || outPages < 0 ||
      pageSize <= 0 || !Number.isFinite(elapsedMs) || elapsedMs <= 0) {
    throw new Error('换页计数、页大小或采样间隔无效')
  }
  const bytesPerSec = (pages: number) => pages * pageSize * 1000 / elapsedMs
  return { kind, inBytesPerSec: bytesPerSec(inPages), outBytesPerSec: bytesPerSec(outPages) }
}

/** 物理内存与交换空间共用一次 /proc/meminfo 或 vm_stat，各自只依赖需要的字段。 */
export function linuxMemBytes(raw: string, key: string): number {
  const match = raw.match(new RegExp(`^${key}:[ \\t]+(\\d+)[ \\t]*kB[ \\t]*$`, 'm'))
  const bytes = Number(match?.[1]) * 1024
  if (!Number.isSafeInteger(bytes)) throw new Error(`/proc/meminfo 缺少或无效 ${key}`)
  return bytes
}

export function macPageSize(raw: string): number {
  const size = Number(raw.match(/^Mach Virtual Memory Statistics: \(page size of (\d+) bytes\)/m)?.[1])
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('vm_stat 缺少或无效 page size')
  return size
}

export function macPages(raw: string, key: string): number {
  const pages = Number(raw.match(new RegExp(`^${key}:[ \\t]+(\\d+)\\.[ \\t]*$`, 'm'))?.[1])
  if (!Number.isSafeInteger(pages)) throw new Error(`vm_stat 缺少或无效 ${key}`)
  return pages
}

function macUsage(raw: string) {
  // sysctl -n vm.swapusage 输出的 M 是 MiB，带两位小数。
  const match = raw.match(/\btotal\s*=\s*(\d+(?:\.\d+)?)M\s+used\s*=\s*(\d+(?:\.\d+)?)M\b/)
  const totalBytes = Math.round(Number(match?.[1]) * 1024 ** 2)
  const usedBytes = Math.round(Number(match?.[2]) * 1024 ** 2)
  if (!Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(usedBytes) || usedBytes > totalBytes) {
    throw new Error('vm.swapusage 交换空间数据无效')
  }
  return { totalBytes, usedBytes }
}

function linuxUsage(raw: string) {
  const totalBytes = linuxMemBytes(raw, 'SwapTotal')
  const freeBytes = linuxMemBytes(raw, 'SwapFree')
  if (freeBytes > totalBytes) throw new Error('/proc/meminfo 交换空间数据无效')
  return { totalBytes, usedBytes: totalBytes - freeBytes }
}

function linuxPages(raw: string, key: string): number {
  const pages = Number(raw.match(new RegExp(`^${key}[ \\t]+(\\d+)[ \\t]*$`, 'm'))?.[1])
  if (!Number.isSafeInteger(pages)) throw new Error(`/proc/vmstat 缺少或无效 ${key}`)
  return pages
}

/** 单次查询内采两次，用单调时钟测量实际间隔。只看 swap 的页数，不计普通文件读写。 */
export async function readUnixSwap(
  platform: 'darwin' | 'linux', memory: Promise<string>, command: HostCommand,
  readProc: (path: string) => Promise<string>, sampleMs: number,
): Promise<SwapInfo> {
  const mac = platform === 'darwin'
  async function sample() {
    const pages = mac ? macPages : linuxPages
    const input = mac ? 'Swapins' : 'pswpin'
    const output = mac ? 'Swapouts' : 'pswpout'
    // Linux 的 getconf 单独查页大小，不能把它的耗时计入两次 vmstat 之间的间隔。
    const linuxSize = mac ? null : (await command('getconf', ['PAGESIZE'])).trim()
    const first = mac ? await memory : await readProc('/proc/vmstat')
    const start = performance.now()
    const pageSize = mac ? macPageSize(first) : Number(linuxSize)
    const beforeIn = pages(first, input)
    const beforeOut = pages(first, output)
    await new Promise(resolve => setTimeout(resolve, sampleMs))
    const second = mac ? await command('/usr/bin/vm_stat', []) : await readProc('/proc/vmstat')
    const elapsedMs = performance.now() - start
    if (mac && macPageSize(second) !== pageSize) throw new Error('vm_stat 两次采样的页大小不一致')
    return pageRates('swap', pages(second, input) - beforeIn, pages(second, output) - beforeOut, pageSize, elapsedMs)
  }
  const [usage, rates] = await Promise.allSettled([
    mac ? command('/usr/sbin/sysctl', ['-n', 'vm.swapusage']).then(macUsage) : memory.then(linuxUsage),
    sample(),
  ])
  const errors: string[] = []
  for (const result of [usage, rates]) {
    if (result.status !== 'rejected') continue
    logError('sysinfo: read swap failed', result.reason)
    errors.push(result.reason instanceof Error ? result.reason.message : String(result.reason))
  }
  return {
    usage: usage.status === 'fulfilled' ? usage.value : null,
    rates: rates.status === 'fulfilled' ? rates.value : null,
    errors,
  }
}
