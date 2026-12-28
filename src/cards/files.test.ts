import { describe, expect, test } from 'bun:test'
import { fileDeliveryCard, FILE_DELIVERY_CARD_ROWS } from './files'
import type { FileDeliverySnapshot } from '../file-delivery-types'

function snapshot(): FileDeliverySnapshot {
  return {
    version: 1, id: 'batch', chatId: 'private-chat', managerOpenId: 'private-user', projectName: 'demo', createdAt: 1,
    folderAccessReady: true, folder: { token: 'folder', url: 'https://example.feishu.cn/drive/folder/test' },
    files: [{ id: 'file', path: '/private/local.pdf', name: '报告.pdf', bytes: 1721119, status: 'ready', file: {
      token: 'token', name: '报告.pdf', bytes: 1721119, url: 'https://example.feishu.cn/file/test',
    } }],
  }
}

describe('independent file cards', () => {
  test('opens files directly and uses native Drive management without exposing local identities', () => {
    const result = fileDeliveryCard(snapshot()) as any
    const serialized = JSON.stringify(result)
    expect(result.schema).toBe('2.0')
    expect(serialized).toContain('[报告.pdf](https://example.feishu.cn/file/test)')
    expect(serialized).toContain('1.6 MB')
    const button = result.body.elements.find((element: any) => element.tag === 'button')
    expect(button.text.content).toBe('管理群文件')
    expect(button.behaviors).toEqual([{ type: 'open_url', default_url: 'https://example.feishu.cn/drive/folder/test' }])
    for (const privateValue of ['private-chat', 'private-user', '/private/local.pdf']) expect(serialized).not.toContain(privateValue)
    expect(serialized).not.toContain('callback')
  })

  test('does not expose management or file links before access and upload succeed', () => {
    const state = snapshot()
    state.folderAccessReady = false
    state.files[0].status = 'failed'
    state.files[0].error = '权限未开通'
    const card = fileDeliveryCard(state) as any
    expect(card.body.elements.some((element: any) => element.tag === 'button')).toBe(false)
    expect(JSON.stringify(card)).not.toContain(state.files[0].file!.url)
    expect(JSON.stringify(card)).toContain('权限未开通')
    expect(JSON.stringify(card)).toContain('1 个未完成')
  })

  test('explains a replacement only on the receipt that opens the new folder', () => {
    const state = snapshot()
    expect(JSON.stringify(fileDeliveryCard(state))).not.toContain('已自动重建')
    state.folder = { token: 'new', url: 'https://example.feishu.cn/drive/folder/new', recreated: true }
    const card = JSON.stringify(fileDeliveryCard(state))
    expect(card).toContain('已自动重建')
    expect(card).toContain('旧文件不会自动恢复')
    expect(card).toContain(state.folder.url)
    state.folderAccessReady = false
    expect(JSON.stringify(fileDeliveryCard(state))).not.toContain('已自动重建')
  })

  test('treats Markdown and HTML in filenames as literal text and rejects unsafe URLs', () => {
    const state = snapshot()
    state.files[0].name = '![](img_attacker) <at id=all> & [x](https://evil.test)'
    let result = JSON.stringify(fileDeliveryCard(state))
    expect(result).not.toContain('![](')
    expect(result).not.toContain('<at ')
    expect(result).toContain('&#33;')
    state.files[0].file!.url = 'javascript:alert(1)'
    expect(() => fileDeliveryCard(state)).toThrow('文件链接无效')
  })

  test('bounds the receipt size while keeping a native folder entry for the entire batch', () => {
    const state = snapshot()
    state.files = Array.from({ length: 100 }, (_, index) => ({ ...state.files[0], id: String(index), name: `file-${index}.pdf` }))
    const result = JSON.stringify(fileDeliveryCard(state))
    expect(result).toContain(`其余 ${100 - FILE_DELIVERY_CARD_ROWS} 个文件`)
    expect(result).toContain('100 个文件')
    expect(result).toContain(state.folder!.url)
    expect(result.length).toBeLessThan(12000)
  })

  test('shows the phone link before original volumes, and never exposes an unverified preview', () => {
    const state = snapshot()
    const original = state.files[0].file!
    const preview = { ...original, name: '视频.手机预览.mp4', url: 'https://example.test/preview' }
    state.files[0] = { ...state.files[0], name: '视频.mp4', preview }
    let result = JSON.stringify(fileDeliveryCard(state))
    expect(result).toContain('[▶ 手机预览](https://example.test/preview)')
    expect(result).toContain(original.url)
    Object.assign(state.files[0], {
      file: undefined, parts: [{ ...original, name: '视频.mp4.001' }, { ...original, name: '视频.mp4.002' }], splitKind: 'raw',
    })
    result = JSON.stringify(fileDeliveryCard(state))
    expect(result.indexOf('手机预览')).toBeGreaterThan(0)
    expect(result.indexOf('手机预览')).toBeLessThan(result.indexOf('视频.mp4.001'))
    expect(result).not.toContain('超过 1 GB')
    state.files[0].previewError = '<未授权>'
    result = JSON.stringify(fileDeliveryCard(state))
    expect(result).toContain('手机预览未完成')
    expect(result).not.toContain('<未授权>')
    expect(result).not.toContain(preview.url)
    expect(result).toContain(original.url)
    state.files[0].status = 'failed'
    expect(JSON.stringify(fileDeliveryCard(state))).not.toContain(original.url)
  })

  test('renders multi-part split deliverables with direct package links and bounds inline part rows', () => {
    const state = snapshot()
    state.files = [{
      id: 'split-zip',
      path: '/private/kit.zip',
      name: '视频素材.zip',
      bytes: 1_200_000_000,
      status: 'ready',
      splitKind: 'zip',
      totalParts: 8,
      parts: Array.from({ length: 8 }, (_, idx) => ({
        token: `tok-${idx + 1}`,
        name: `视频素材.part${idx + 1}.zip`,
        bytes: 150_000_000,
        url: `https://example.feishu.cn/file/part-${idx + 1}`,
      })),
    }]
    const result = JSON.stringify(fileDeliveryCard(state))
    expect(result).toContain('已自动拆为 8 个独立压缩包')
    expect(result).toContain('[视频素材.part1.zip](https://example.feishu.cn/file/part-1)')
    expect(result).toContain('[视频素材.part6.zip](https://example.feishu.cn/file/part-6)')
    expect(result).toContain('其余 2 个分包请打开文件夹查看')
    expect(result).not.toContain('/private/kit.zip')
    expect(result.length).toBeLessThan(12000)
  })
})

test('long split filenames and diagnostics leave room for the folder button and honest totals', () => {
  const state = snapshot()
  state.error = '错误'.repeat(30000)
  state.files = Array.from({ length: 12 }, (_, i) => ({
    id: 'row' + i, path: '/private/item', name: '演示.zip', status: 'ready',
    parts: Array.from({ length: 6 }, (_, index) => ({
      token: 'tok', name: '_'.repeat(190) + index, url: 'https://example.test/item/' + index, bytes: 1024,
    })),
  }))
  const result = JSON.stringify(fileDeliveryCard(state))
  expect(Buffer.byteLength(result)).toBeLessThan(28000)
  expect(result).toContain('12 个文件')
  expect(result).toContain('其余')
  expect(result).toContain('详情过长，已截断')
  expect(result).toContain(state.folder!.url)
  expect(result).toContain('https://example.test/item/5')
})
