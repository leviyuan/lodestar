/** 单文件、离线。运行 node ./lodestar-tpm.mjs；构建见同目录 build.ts。 */
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync } from 'node:fs'
import { availableParallelism, homedir, tmpdir, totalmem } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'
import { version } from '../../package.json'
import { TOKEN_STATS_PRICES_FILE } from '../../src/paths'
import { writeStateFileAtomic } from '../../src/state-store'
import { DEVICE_TPM_WAIT_MS, GROUP_TPM_WAIT_MS, formatTps } from '../../src/token-stats/tpm'
import type { TpmInput } from '../../src/token-stats/scan'
import { DeviceTpmWorker } from '../../src/token-stats/device-worker'
import { TpmMemory } from '../../src/token-stats/tpm-memory'
import { environment, seedCaches, space } from './environment'
import { measure, type Run } from './measure'
import { failure, profileWorker } from './profile'

const TOTAL_MS = 300_000
const HOT_READS = 5
function outputFile() {
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 17)
  const dirs = [process.cwd(), dirname(fileURLToPath(import.meta.url)), homedir(), tmpdir()]
  for (const dir of new Set(dirs)) {
    const path = join(dir, 'lodestar-tps-' + stamp + '.json')
    try {
      closeSync(openSync(path, 'wx', 0o600))
      return path
    } catch {}
  }
}

async function main() {
  // 快照写入失败也不能触发生产日志的落盘、迁移或清理。
  process.env.NODE_ENV = 'test'
  const args = process.argv.slice(2)
  const verify = !args.length
  if (args.length > 1 || (!verify && args[0] !== '--full')) {
    console.log('用法  node ./' + basename(fileURLToPath(import.meta.url)) +
      ' [--full]\n默认复测本机 tps，--full 增测旧版和空缓存。请用运行 Lodestar 的系统账号执行。')
    return
  }
  const started = performance.now()
  const deadline = started + TOTAL_MS
  const path = outputFile()
  const runs: Run[] = []
  const scanner = new DeviceTpmWorker(new URL(import.meta.url))
  const report = {
    probe: 'lodestar-tps/6', mode: verify ? 'verify' : 'full', baseVersion: version,
    runtime: { node: process.versions.node, bun: process.versions.bun, platform: process.platform, arch: process.arch,
      cpu: availableParallelism(), ramMiB: Math.round(totalmem() / 1024 / 1024) },
    limitsMs: { group: GROUP_TPM_WAIT_MS, device: DEVICE_TPM_WAIT_MS, total: TOTAL_MS },
    deviceScope: 'all-recent-bindings-proxy', groupScope: 'latest-binding-and-largest-if-different',
    environment: undefined as Awaited<ReturnType<typeof environment>>['info'] | undefined,
    cache: undefined as ReturnType<typeof seedCaches> | undefined, seedMs: 0,
    runs, skipped: [] as string[], phase: 'startup', elapsedMs: 0, cleanup: 'pending',
    error: undefined as string | undefined,
  }
  let tmp: string | undefined, fileOk = false
  function save() {
    report.elapsedMs = Math.round(performance.now() - started)
    if (!path) return
    try {
      writeStateFileAtomic(path, JSON.stringify(report, null, 2) + '\n', { createParent: false })
      fileOk = true
    } catch { fileOk = false }
  }
  const timer = setInterval(() => {
    save()
    console.log('  正在测量 ' + report.phase + '，累计 ' + Math.round(report.elapsedMs / 1000) + ' 秒。')
  }, 10_000)
  try {
    console.log('Lodestar tps 离线诊断 · 不启动服务，不上传数据，不改原缓存。')
    if (path) console.log('报告文件 ' + basename(path))
    save()
    report.phase = 'environment'
    const { roots, index, worker, info } = await environment()
    report.environment = info
    save()
    report.phase = 'cacheSnapshot'
    tmp = mkdtempSync(join(tmpdir(), 'lodestar-tpm-'))
    const device = join(tmp, 'device'), group = join(tmp, 'group'), large = join(tmp, 'large')
    const packaged = join(tmp, 'packaged')
    const seedStart = performance.now()
    const dirs = [device]
    if (!verify) {
      if (index.latest) dirs.push(group)
      if (index.largest) dirs.push(large)
      if (worker) dirs.push(packaged)
    }
    report.cache = seedCaches(dirs, Math.min(deadline, seedStart + 30_000))
    report.seedMs = Math.round(performance.now() - seedStart)
    const base = { kind: 'tpm' as const, asOf: Date.now(), roots, priceFile: TOKEN_STATS_PRICES_FILE }
    const run = async (name: string, label: string, input: TpmInput, warm = true, installed?: string) => {
      if (performance.now() >= deadline) { report.skipped.push(name + '.timeBudget'); return }
      if ((space(tmp!) ?? Infinity) < 100) { report.skipped.push(name + '.lowDisk'); return }
      report.phase = name
      console.log(label)
      save()
      await measure(name, input, runs, deadline, save, installed, warm, scanner)
    }
    const panel = { ...base, sessions: index.sessions }
    await run('device.current', '测本机现有缓存和刷新', { ...panel, cacheDir: device })
    if (verify && runs.some(r => r.name === 'device.current.warm' && r.outcome === 'complete')) {
      // 每次都重取截止时间并等待新结果。保留前一版使用的第二次刷新名称以便前后对照。
      for (let i = 2; i <= HOT_READS; i++) {
        const name = i === 2 ? 'device.recheck' : 'device.recheck' + i
        await run(name, '连续刷新 ' + i + ' / ' + HOT_READS, { ...panel, cacheDir: device }, false)
        if (runs.at(-1)?.name !== name || runs.at(-1)?.outcome !== 'complete') break
      }
    }
    if (index.latest) {
      await run('group.current', '测最近登记的群', { ...base, scope: index.latest, cacheDir: verify ? device : group }, !verify)
      if (index.largest) await run('group.largest', '测绑定记录最多的群',
        { ...base, scope: index.largest, cacheDir: verify ? device : large }, !verify)
    } else {
      report.skipped.push('group.noUsableBinding')
      console.log('没有可以核实的群绑定，跳过群测试。')
    }
    if (verify) {
      const deviceReads = runs.filter(r => r.name.startsWith('device.'))
      const result = deviceReads.at(-1)?.result
      const rates = result?.tps10m1h1d
      console.log('本机 tps 10m / 1h / 1d  ' + (rates ? rates.map(formatTps).join(' / ') : 'MISS')
        + (result?.status === 'partial' ? '（部分记录缺失）' : ''))
      const elapsed = (row?: Run) => row?.freshMs == null || !row.result?.tps10m1h1d ? 'MISS' : row.freshMs + ' ms'
      console.log('首次准备并计算  ' + elapsed(deviceReads[0]))
      const checks = deviceReads.slice(1)
      console.log('连续刷新计算新值  ' + (checks.map(elapsed).join(' / ') || 'MISS'))
      const within = checks.filter(r => r.result?.tps10m1h1d && (r.freshMs ?? Infinity) <= 2000).length
      console.log('2 秒内得到新值  ' + within + ' / ' + HOT_READS + ' 次')
      console.log('读取上次快照（单独计时）  ' + (deviceReads.filter(r => r.snapshotReadMs != null)
        .map(r => r.snapshotReadMs + ' ms').join(' / ') || 'MISS'))
      report.phase = 'finished'
      return
    }
    if (worker) {
      await run('installed.current', '用本机发行版统计线程核对', { ...panel, cacheDir: packaged }, false, worker)
    }
    // 离线无法知道 daemon 正在运行哪些项目。用相同的热缓存去掉会话归属计算，给出耗时对照。
    if (index.latest && runs.some(r => r.name === 'device.current.warm' && r.outcome === 'complete')) {
      await run('device.withoutSessions', '测不计算会话归属时的本机热读', { ...base, sessions: [], cacheDir: device }, false)
    }
    if (report.cache.copied) {
      if (index.latest) {
        const cold = join(tmp, 'cold-group')
        mkdirSync(cold, { mode: 0o700 })
        await run('group.cold', '测群空缓存和重建后读取', { ...base, scope: index.latest, cacheDir: cold })
      }
      const cold = join(tmp, 'cold-device')
      mkdirSync(cold, { mode: 0o700 })
      await run('device.cold', '测本机空缓存和重建后读取', { ...panel, cacheDir: cold })
    } else {
      report.skipped.push('cold.currentCopyAlreadyEmpty')
    }
    report.phase = 'finished'
  } catch (error) {
    report.error = failure(error)
    process.exitCode = 1
  } finally {
    clearInterval(timer)
    await scanner.close()
    try {
      if (tmp) rmSync(tmp, { recursive: true, force: true, maxRetries: 3 })
      report.cleanup = 'ok'
    } catch (error) {
      report.cleanup = failure(error)
      console.log('临时缓存清理失败。请勿发送临时目录。')
    }
    save()
    if (fileOk) console.log('请只发回这个 JSON 文件\n' + path)
    else console.log('文件保存失败，请复制下面的脱敏 JSON\n' + JSON.stringify(report))
  }
}

if (isMainThread) await main()
else if (workerData.kind === 'device-tpm') {
  const memory = new TpmMemory()
  parentPort!.on('message', (input: TpmInput) => { void profileWorker(input, memory) })
} else await profileWorker(workerData)
