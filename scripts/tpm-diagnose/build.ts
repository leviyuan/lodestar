/** bun scripts/tpm-diagnose/build.ts /absolute/path/lodestar-tpm.mjs */
import { writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { version } from '../../package.json'

export async function buildProbe(out: string) {
  if (!out || !isAbsolute(out) || !out.endsWith('.mjs')) throw new Error('请传入新的 .mjs 文件绝对路径')
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, 'index.ts')], target: 'node', format: 'esm',
    banner: '#!/usr/bin/env node\n// 基于 Lodestar ' + version + ' 的 TPM 离线复测。用 Node 运行本文件，发送生成的 JSON 即可。',
    external: ['bun:sqlite'],
    plugins: [{
      name: 'offline',
      setup(builder) {
        // cachedCatalog 与联网更新在同一文件。诊断文件不打包任何请求实现。
        builder.onLoad({ filter: /[\\/]src[\\/]network\.ts$/ }, () => ({
          contents: 'export function networkFetch(){ throw new Error("offline") }', loader: 'js',
        }))
      },
    }],
  })
  if (result.outputs.length !== 1 || !result.success) throw new Error('单文件打包失败')
  // 从软链接依赖目录构建时，Bun 的来源注释可能包含构建机器的路径。
  const code = (await result.outputs[0].text()).replace(/^\/\/ (?:\.\.[\\/])+.*?[\\/]node_modules[\\/]/gm, '// node_modules/')
  writeFileSync(out, code, { mode: 0o600, flag: 'wx' })
}

if (import.meta.main) await buildProbe(process.argv[2])
