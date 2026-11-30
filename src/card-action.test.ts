import { describe, expect, test } from 'bun:test'

import { actionCardResponse } from './card-action'
import { neutralizeMarkdownImagesInCard, sanitizeMarkdownForCardKit } from './cards/elements'

const testCard = { schema: '2.0', body: { elements: [] } }

describe('card action callback response', () => {
  test('wraps replacement cards in the documented card action response shape', () => {
    const result = actionCardResponse(testCard)

    expect(result).toEqual({ card: { type: 'raw', data: testCard } })
    expect((result as any).schema).toBeUndefined()
    expect((result as any).toast).toBeUndefined()
  })

  test('applies the outbound card pass of sendCard/updateCard once, without escaping already sanitized text again', () => {
    const zwsp = String.fromCodePoint(0x200b)
    const sanitized = sanitizeMarkdownForCardKit('结果 a<b & ![图](img_key) `<at id=all></at>`')
    const card = { schema: '2.0', body: { elements: [{ tag: 'column_set', columns: [{ tag: 'column', elements: [
      { tag: 'markdown', content: "<font color='red'>失败</font> ![x](img_key) `<at id=all></at>`" },
      { tag: 'markdown', content: '<at id=ou_owner></at> 请回复' },
      { tag: 'markdown', content: sanitized },
    ] }] }, { tag: 'img', img_key: 'img_v2_uploaded' }] } }
    const data = actionCardResponse(card).card.data as any
    expect(data.body.elements[0].columns[0].elements.map((element: any) => element.content)).toEqual([
      `<font color='red'>失败</font> 🖼️ x (img_key) \`<${zwsp}at id=all></at>\``,
      '<at id=ou_owner></at> 请回复',
      sanitized,
    ])
    expect(sanitized).toBe(`结果 a&lt;b &amp; 🖼️ 图 (img_key) \`<${zwsp}at id=all></at>\``)
    expect(data.body.elements[1]).toEqual({ tag: 'img', img_key: 'img_v2_uploaded' })
    // The input is not mutated, and updateCard's second pass over the response changes nothing.
    expect((card.body.elements[0] as any).columns[0].elements[0].content).toContain('![x](img_key)')
    expect(neutralizeMarkdownImagesInCard(data)).toEqual(data)
  })
})
