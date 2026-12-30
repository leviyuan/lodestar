import { join } from 'node:path'

/**
 * Bun 宏仅在源码转译和打包时执行。单独编译浏览器入口，避免宿主的 minify / 混淆
 * 改写交互函数引用；Node 发布包内只剩一个 JS 字符串。宏内不能嵌套 Bun.build。
 */
export function chartBundle(): string {
  const build = Bun.spawnSync([process.execPath, 'build', join(import.meta.dirname, 'chart-browser.ts'),
    '--target=browser', '--format=iife', '--minify'], { stdout: 'pipe', stderr: 'pipe' })
  const script = build.stdout.toString().trim()
  if (build.exitCode !== 0 || !script || /<\/script/i.test(script)) throw new Error('统计图表脚本构建失败')
  return script
}
