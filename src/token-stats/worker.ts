import { parentPort, workerData } from 'node:worker_threads'
import { TOKEN_STATS_EVENTS_DIR } from '../paths'
import { takeUnreadableStateNotices } from '../state-store'
import { historyRoots, scanHistory, scanTpm } from './history'
import { cachedCatalog, loadCatalog } from './openrouter'
import type { ScanInput, TpmInput } from './scan'
import { TpmMemory } from './tpm-memory'

const port = parentPort!
async function perform(input: ScanInput | TpmInput, memory?: TpmMemory) {
  try {
    const { codexHome, claudeConfig, priceFile, asOf } = input
    const roots = input.roots ?? historyRoots(codexHome, claudeConfig)
    // 显式提供历史根目录的离线扫描与测试不接触设备缓存。
    const cacheDir = input.cacheDir ?? (input.roots ? undefined : TOKEN_STATS_EVENTS_DIR)
    const report = input.kind === 'tpm'
      ? await scanTpm(roots, asOf, priceFile ? cachedCatalog(priceFile) : undefined, input.scope, input.sessions, cacheDir, undefined, memory)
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
