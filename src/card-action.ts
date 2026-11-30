import { neutralizeMarkdownImagesInCard } from './cards/elements'

export interface ActionCardResponse {
  card: {
    type: 'raw'
    data: object
  }
}

export function actionCardResponse(card: object): ActionCardResponse {
  // EventDispatcher forwards this object as card.action.trigger's callback
  // response. Feishu expects JSON cards under `card.type=raw` + `card.data`;
  // returning the raw card JSON, or patching the message before ACK, causes
  // callback format errors or client-side rollback/flicker in practice.
  // The card bypasses sendCard/updateCard, so it gets their outbound pass here. The pass
  // only rewrites what it would match again, so a later updateCard of it changes nothing.
  return { card: { type: 'raw', data: neutralizeMarkdownImagesInCard(card) } }
}
