import { spawn } from 'node:child_process'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'

const MiB = 1024 ** 2
const GiB = 1024 ** 3
// 原格式上传的云盘预览限制。其他常见视频容器没有原生预览，单独提供 MP4。
const PREVIEW_LIMITS = new Map<string, number>([
  ['.mp4', 10 * GiB], ['.m4v', 10 * GiB], ['.mkv', 10 * GiB], ['.flv', 10 * GiB], ['.wmv', 10 * GiB],
  ['.mov', 6 * GiB], ['.avi', 6 * GiB],
  ['.webm', 0], ['.mpeg', 0], ['.mpg', 0], ['.m2ts', 0], ['.mts', 0], ['.3gp', 0],
])

export function needsVideoPreview(name: string, bytes: number, split: boolean): boolean {
  const limit = PREVIEW_LIMITS.get(extname(name).toLowerCase())
  return limit !== undefined && (split || bytes > limit)
}

// 仅打开本机媒体容器，拒绝播放列表、外部协议和按文件名展开的序列。
const INPUT_OPTIONS = ['-protocol_whitelist', 'file', '-format_whitelist',
  'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf,flv,mpeg,mpegts']

function runMediaTool(command: 'ffprobe' | 'ffmpeg', args: string[], signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  return new Promise((done, reject) => {
    const { PATH, SystemRoot, WINDIR, TEMP, TMP, TMPDIR } = process.env
    const child = spawn(command, ['-v', 'error', ...args], {
      stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: { PATH, SystemRoot, WINDIR, TEMP, TMP, TMPDIR },
    })
    let output = ''
    let failure: NodeJS.ErrnoException | undefined
    const cancel = () => { child.kill('SIGKILL') }
    signal?.addEventListener('abort', cancel, { once: true })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', data => { output = (output + data).slice(0, 4096) })
    child.on('error', error => { failure = error })
    // Wait for close, including after cancellation, before removing the temporary output on Windows.
    child.once('close', code => {
      signal?.removeEventListener('abort', cancel)
      if (signal?.aborted) reject(signal.reason)
      else if (failure?.code === 'ENOENT') reject(new Error('未找到 ' + command + '，请在运行 Lodestar 的电脑上安装 FFmpeg（含 ffprobe）'))
      else if (failure || code !== 0) reject(new Error(`${command} 处理失败（${failure?.code ?? code ?? 'MISS'}），请检查视频格式与 H.264 编码支持`))
      else done(output)
    })
  })
}

async function duration(path: string, signal?: AbortSignal): Promise<number> {
  const value = await runMediaTool('ffprobe', [
    ...INPUT_OPTIONS, '-select_streams', 'V:0', '-show_entries', 'stream=index:format=duration', '-of', 'json', path,
  ], signal)
  const info = JSON.parse(value)
  const seconds = Number(info.format?.duration)
  if (!info.streams?.length || !Number.isFinite(seconds) || seconds <= 0) throw new Error('无法确认视频轨道或时长')
  return seconds
}

/** Only the additional mobile copy is transcoded. Never publish a truncated preview. */
export async function withVideoPreview<T>(
  path: string, byteLimit: number, upload: (previewPath: string) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  const source = resolve(path)
  const seconds = await duration(source, signal)
  const limit = Math.min(256 * MiB, byteLimit)
  const kbps = Math.floor(limit * 8 * 0.85 / seconds / 1000)
  const audio = kbps < 500 ? 48 : 96
  const video = Math.min(2200, kbps - audio)
  if (video < 80) throw new Error('视频过长，无法在单文件限制内生成完整预览')
  const height = video < 350 ? 240 : video < 850 ? 480 : 720
  const width = Math.round(height * 16 / 9)
  const dir = await mkdtemp(join(tmpdir(), 'lodestar-preview-'))
  try {
    const output = join(dir, 'preview.mp4')
    await runMediaTool('ffmpeg', [
      '-nostdin', '-xerror', ...INPUT_OPTIONS, '-i', source, '-map', '0:V:0', '-map', '0:a:0?',
      '-map_metadata', '-1', '-map_chapters', '-1',
      '-vf', `scale=w='min(iw,${width})':h='min(ih,${height})':force_original_aspect_ratio=decrease:force_divisible_by=2`,
      '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-fpsmax', '30',
      '-crf', '24', '-maxrate', video + 'k', '-bufsize', (video * 2) + 'k',
      '-c:a', 'aac', '-ac', '2', '-b:a', audio + 'k', '-movflags', '+faststart', '-fs', String(limit), output,
    ], signal)
    if ((await stat(output)).size > limit || (await duration(output, signal)) < seconds - 0.5) {
      throw new Error('压缩后的视频超出限制或不完整')
    }
    signal?.throwIfAborted()
    return await upload(output)
  } finally { await rm(dir, { recursive: true, force: true }) }
}
