import { parentPort, workerData } from 'node:worker_threads'
import { TOKEN_STATS_EVENTS_DIR } from '../paths'
import { takeUnreadableStateNotices } from '../state-store'
import { historyRoots, scanHistory, scanTpm } from './history'
import { cachedCatalog, loadCatalog } from './openrouter'
import type { ScanInput, TpmInput } from './scan'

const input = workerData as ScanInput | TpmInput
const port = parentPort!
try {
  const { codexHome, claudeConfig, priceFile, asOf } = input
  const roots = input.roots ?? historyRoots(codexHome, claudeConfig)
  // 显式提供历史根目录的离线扫描与测试不接触设备缓存。
  const cacheDir = input.cacheDir ?? (input.roots ? undefined : TOKEN_STATS_EVENTS_DIR)
  const report = input.kind === 'tpm'
    ? await scanTpm(roots, asOf, priceFile ? cachedCatalog(priceFile) : undefined, input.scope, input.sessions, cacheDir)
    : await scanHistory(roots, asOf, progress => port.postMessage({ progress }), input.archiveDir,
      priceFile ? await loadCatalog(priceFile, asOf) : undefined, cacheDir)
  port.postMessage({ report, notices: takeUnreadableStateNotices() })
} catch {
  // 不能将路径或解析错误中可能出现的原文传回 daemon。
  port.postMessage({ failed: true, notices: takeUnreadableStateNotices() })
} finally {
  port.close()
}
