import { parentPort, workerData } from 'node:worker_threads'
import { TOKEN_STATS_EVENTS_DIR } from '../paths'
import { takeUnreadableStateNotices } from '../state-store'
import { historyRoots, scanHistory, scanTpm } from './history'
import { cachedCatalog, loadCatalog } from './openrouter'
import type { ScanInput, TpmInput } from './scan'
import type { TpmScanResult } from './tpm'
import { TpmMemory } from './tpm-memory'

const port = parentPort!

/** 源码部署时旧宿主可能按需加载新版 Worker。仅在向仍显示每分钟单位的旧宿主
 * 回传时转换，不能让同一张卡的单位和数字跨版本错配。新宿主显式请求 tps。 */
function forHost(result: TpmScanResult | null): TpmScanResult | null {
  if (!result || workerData.rateUnit === 'tps') return result
  const convert = (rates: number[]) => { for (let i = 0; i < rates.length; i++) rates[i] *= 60 }
  convert(result.total)
  for (const row of result.models) convert(row.rates)
  for (const row of result.providers ?? []) if (row.rates) convert(row.rates)
  for (const row of result.sessions ?? []) if (row) row.rate *= 60
  return result
}

async function perform(input: ScanInput | TpmInput, memory?: TpmMemory) {
  try {
    const { codexHome, claudeConfig, priceFile, asOf } = input
    const roots = input.roots ?? historyRoots(codexHome, claudeConfig)
    // 显式提供历史根目录的离线扫描与测试不接触设备缓存。
    const cacheDir = input.cacheDir ?? (input.roots ? undefined : TOKEN_STATS_EVENTS_DIR)
    const report = input.kind === 'tpm'
      ? forHost(await scanTpm(roots, asOf, priceFile ? cachedCatalog(priceFile) : undefined,
        input.scope, input.sessions, cacheDir, undefined, memory))
      : await scanHistory(roots, asOf, input.archiveDir,
        priceFile ? await loadCatalog(priceFile, asOf) : undefined, cacheDir)
    port.postMessage({ report, notices: takeUnreadableStateNotices() })
  } catch {
    // 不能将路径或解析错误中可能出现的原文传回 daemon。
    port.postMessage({ failed: true, notices: takeUnreadableStateNotices() })
  }
}

if (workerData.kind === 'device-tpm') {
  const memory = new TpmMemory()
  port.on('message', (input: TpmInput) => { void perform(input, memory) })
} else {
  try { await perform(workerData) } finally { port.close() }
}
