import type { FileDeliverySnapshot, FileDeliveryEntry } from '../file-delivery-types'
import { CARD_JSON_SAFE_BYTES, ELEMENTS, serializedCardBytes } from './elements'
import { diagnosticPreview } from './task-content'

export const FILE_DELIVERY_CARD_ROWS = 12
export const FILE_DELIVERY_INLINE_PARTS = 6

export function fileSizeLabel(bytes: number | undefined): string {
  if (bytes === undefined) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

function escapeText(text: string): string {
  return text.replace(/[&<>\[\]()*_`!\\#|~]/g, char => `&#${char.charCodeAt(0)};`).replace(/[\r\n]+/g, ' ')
}

function linkUrl(url: string): string {
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error('文件链接无效')
  return parsed.href.replace(/[()]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

function icon(name: string): string {
  const extension = name.split('.').at(-1)?.toLowerCase()
  if (['mp4', 'mov', 'mkv', 'webm', 'm4v', 'flv', 'wmv', 'avi', 'mpeg', 'mpg', 'm2ts', 'mts', '3gp'].includes(extension ?? '')) return '🎬'
  if (['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(extension ?? '')) return '🖼️'
  if (['zip', '7z', 'tar', 'gz'].includes(extension ?? '')) return '📦'
  if (['xlsx', 'xls', 'csv'].includes(extension ?? '')) return '📊'
  return '📄'
}

function fileRow(file: FileDeliveryEntry): object {
  const name = escapeText(file.name)
  const preview = file.status !== 'ready' ? '' : file.previewError
    ? `\n<font color='orange'>手机预览未完成 · ${diagnosticPreview(file.previewError, 1500, escapeText)}</font>`
    : file.preview?.url ? `\n[▶ 手机预览](${linkUrl(file.preview.url)}) · MP4 · ${fileSizeLabel(file.preview.bytes)}` : ''
  if (file.status === 'ready' && file.parts && file.parts.length > 0) {
    const splitNote = file.splitKind === 'zip'
      ? `超出云盘单文件上限，已自动拆为 ${file.parts.length} 个独立压缩包（可分别直接解压）`
      : `超出云盘单文件上限，原件共 ${file.parts.length} 卷（可用 7-Zip / Keka 打开 .001）`
    const shownParts = file.parts.slice(0, FILE_DELIVERY_INLINE_PARTS)
    const partLines = shownParts.map(part =>
      `· [${escapeText(part.name)}](${linkUrl(part.url)}) <font color='grey'>(${fileSizeLabel(part.bytes)})</font>`,
    )
    if (file.parts.length > shownParts.length) {
      partLines.push(`<font color='grey'>· 其余 ${file.parts.length - shownParts.length} 个分包请打开文件夹查看</font>`)
    }
    const description = `<font color='grey'>${fileSizeLabel(file.bytes)} · ${splitNote}</font>\n${partLines.join('\n')}`
    return {
      tag: 'column_set', flex_mode: 'none', horizontal_spacing: '12px',
      columns: [
        { tag: 'column', width: '32px', vertical_align: 'center', elements: [{ tag: 'markdown', content: icon(file.name) }] },
        { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [{ tag: 'markdown', content: `${name}${preview}\n${description}` }] },
      ],
    }
  }
  const title = file.status === 'ready' && file.file?.url ? `[${name}](${linkUrl(file.file.url)})` : name
  const pendingLabel = file.status === 'pending'
    ? (file.totalParts && file.totalParts > 1
        ? ` · 分包上传中 (${file.parts?.filter(part => part.url).length ?? 0}/${file.totalParts})`
        : ' · 上传中')
    : ''
  const description = file.status === 'failed'
    ? `<font color='red'>${diagnosticPreview(file.error ?? '交付失败', 1500, escapeText)}</font>`
    : `<font color='grey'>${fileSizeLabel(file.bytes)}${pendingLabel}</font>`
  return {
    tag: 'column_set', flex_mode: 'none', horizontal_spacing: '12px',
    columns: [
      { tag: 'column', width: '32px', vertical_align: 'center', elements: [{ tag: 'markdown', content: icon(file.name) }] },
      { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [{ tag: 'markdown', content: `${title}${preview}\n${description}` }] },
    ],
  }
}

/** An immutable delivery receipt. Native Drive owns the live file list and management UI. */
export function fileDeliveryCard(snapshot: FileDeliverySnapshot): object {
  const ready = snapshot.files.filter(file => file.status === 'ready').length
  const failed = snapshot.files.filter(file => file.status === 'failed').length
  const summary = `${ready} 个文件${failed ? ` · ${failed} 个未完成` : ''}`
  const folderUrl = snapshot.folderAccessReady && snapshot.folder ? linkUrl(snapshot.folder.url) : undefined
  const ordered = [...snapshot.files.filter(file => file.status === 'failed'), ...snapshot.files.filter(file => file.status !== 'failed')]
  // A single split file can contain six long names and links. Count whole
  // rows, reserving room for the summary, failure notice and folder button.
  const visible: object[] = []
  let remaining = CARD_JSON_SAFE_BYTES - 4000 - serializedCardBytes({ folderUrl, name: snapshot.projectName })
  for (const entry of ordered.slice(0, FILE_DELIVERY_CARD_ROWS)) {
    const row = fileRow(entry)
    remaining -= serializedCardBytes(row) + 1
    if (remaining < 0) break
    visible.push(row)
  }
  const hiddenFailures = Math.max(0, failed - visible.length)
  const omitted = ordered.length - visible.length
  const hiddenNotice = [
    `其余 ${omitted} 个文件${hiddenFailures ? `中有 ${hiddenFailures} 个未完成` : ''}`,
    ...(folderUrl && omitted > hiddenFailures ? ['请打开文件夹查看已上传文件'] : []),
  ].join('，')
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default', summary: { content: `交付文件 · ${summary}` } },
    header: {
      title: { tag: 'plain_text', content: '📁 交付文件' },
      subtitle: { tag: 'plain_text', content: `${snapshot.projectName} · ${new Date(snapshot.createdAt).toLocaleString('zh-CN', { hour12: false })}` },
      template: ready || !failed ? 'blue' : 'red',
    },
    body: { padding: '16px', vertical_spacing: '16px', elements: [
      { tag: 'markdown', content: `**本次云空间交付 · ${summary}**` },
      {
        tag: 'column_set', element_id: ELEMENTS.fileDeliveryList, flex_mode: 'none', background_style: 'grey-50',
        columns: [{ tag: 'column', width: 'weighted', weight: 1, padding: '12px', vertical_spacing: '12px', elements: [
          ...visible,
          ...(omitted ? [{ tag: 'markdown', content: `<font color='grey'>${hiddenNotice}</font>` }] : []),
        ] }],
      },
      ...(snapshot.error ? [{ tag: 'markdown', content: `<font color='red'>${diagnosticPreview(snapshot.error, 2000, escapeText)}</font>` }] : []),
      ...(folderUrl ? [
        { tag: 'button', text: { tag: 'plain_text', content: '管理群文件' }, type: 'primary_filled', width: 'fill', behaviors: [{ type: 'open_url', default_url: folderUrl }] },
        { tag: 'markdown', content: snapshot.folder?.recreated
          ? '原群文件夹已删除或不存在，已自动重建。旧文件不会自动恢复。'
          : '<font color=\'grey\'>卡片仅列本次交付的云空间文件。可在群文件夹中查看、重命名、移动或删除文件。</font>', text_size: 'notation' },
      ] : []),
    ] },
  }
}
