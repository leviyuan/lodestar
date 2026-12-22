import { expect, test } from 'bun:test'
import { onModelPage, type ModelPanelState } from './session-model'
import type { Session } from './session'
import { CARD_JSON_SAFE_BYTES, serializedCardBytes } from './cards/elements'

test('model pages account for the actual callback data and retain stable choices across navigation', async () => {
  const sourceId = 'catalog'
  const catalog = Array.from({ length: 45 }, (_, index) => ({
    sourceId, model: '长标识'.repeat(50) + index, displayName: '模型 ' + index,
    efforts: ['low', 'medium', 'high', 'xhigh'].map(effort => ({ effort, description: '说明'.repeat(12) })),
  }))
  const panel: ModelPanelState = { models: [], catalog, sourceId, editable: true, mode: 'select' }
  const session = {
    sessionName: 'project', modelPanels: new Map([['panel', panel]]),
    currentModelLabel: () => null, currentEffortLabel: () => null, tokenSource: () => null,
  } as unknown as Session
  const seen: string[] = []
  for (let page = 0; page < (panel.totalPages ?? 1); page++) {
    const result = await onModelPage(session, 'panel', sourceId, page)
    expect(result.ok).toBe(true)
    expect(serializedCardBytes(result.card!)).toBeLessThan(CARD_JSON_SAFE_BYTES)
    for (const model of panel.models) {
      expect(JSON.stringify(result.card)).toContain(JSON.stringify(model.model))
      seen.push(model.model)
    }
  }
  expect(panel.totalPages).toBeGreaterThan(3)
  expect(seen).toEqual(catalog.map(item => item.model))
  const pages = panel.pages
  await onModelPage(session, 'panel', sourceId, 0)
  expect(panel.pages).toBe(pages)
  expect(panel.models).toEqual(pages![0]!)
  expect((await onModelPage(session, 'panel', sourceId, pages!.length)).ok).toBe(false)
  expect(panel.models).toEqual(pages![0]!)
})
