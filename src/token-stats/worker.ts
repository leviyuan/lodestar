import { parentPort, workerData } from 'node:worker_threads'
import { takeUnreadableStateNotices } from '../state-store'
import { historyRoots, scanHistory } from './history'
import { loadCatalog } from './openrouter'
import type { ScanInput } from './scan'

const { codexHome, claudeConfig, roots, asOf, archiveDir, priceFile } = workerData as ScanInput
const port = parentPort!
try {
  const prices = priceFile ? await loadCatalog(priceFile, asOf) : undefined
  const report = await scanHistory(roots ?? historyRoots(codexHome, claudeConfig), asOf,
    progress => port.postMessage({ progress }), archiveDir, prices)
  port.postMessage({ report, notices: takeUnreadableStateNotices() })
} catch {
  // 不能将路径或解析错误中可能出现的原文传回 daemon。
  port.postMessage({ failed: true, notices: takeUnreadableStateNotices() })
} finally {
  port.close()
}
