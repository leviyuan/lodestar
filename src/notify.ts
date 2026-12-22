/**
 * Outbound notification HTTP endpoint — any local process can POST a
 * markdown message + project name and it lands in the matching Feishu
 * group as a one-shot interactive card (non-streaming).
 *
 * Default bind: 127.0.0.1:9876. No auth — the daemon trusts loopback
 * on the assumption that anything able to hit this port is already
 * owner-equivalent (same security tier as the bot's stdin and the
 * debug.sock). The listener refuses any non-loopback bind; remote access
 * is not supported.
 *
 *   POST /notify
 *     Content-Type: application/json
 *     { "project": "feishu",
 *       "text":    "**build done** 12 files",
 *       "title":   "build",                    // optional, default = project
 *       "level":   "info" | "warn" | "error"   // optional, default "info"
 *       "images":  ["/abs/a.png", ...],        // optional, uploaded + embedded
 *       "buttons": [                           // optional, one full-width row each
 *         {"id":"approve","text":"✅ 通过","type":"primary"},
 *         {"id":"reject", "text":"❌ 拒绝","type":"danger"}
 *       ],
 *       "callback": "http://127.0.0.1:9999/hook"  // optional loopback URL (push)
 *     }
 *   For a text-reply card, omit buttons and set "allow_reply": true.
 *   For a plain notification, omit both. All three types support text/images.
 *   → 200 { ok: true, message_id, notify_id?, image_errors? }
 *         image_errors=[{index,src,error}] lists images that failed to upload
 *         (the card shows them in red); the card itself was sent
 *   → 400 bad/empty json or missing/invalid field
 *   → 404 project not bound to any Feishu group
 *   → 413 request or resulting card too large, no message sent
 *   → 500 {ok:false, sent:true, message_id, notify_id, error} card delivered, registration not saved
 *   → 502 feishu sendCard failed (network / API rejection)
 *
 *   GET /notify/result/<notify_id>
 *     → 200 {notify_id,project,message_id,resolved,button?,resolved_at?}
 *     → 404 unknown notify_id
 *
 * Buttons turn the one-shot card into a two-way control that stays on
 * the host. The daemon bakes a `notify_id` into every button. Two ways
 * to read the click back, both loopback-only:
 *   • push — caller pledges a `callback` URL; on tap the daemon POSTs
 *     the choice there (see `notify-callbacks.ts`).
 *   • pull — `callback` omitted; the caller polls
 *     `GET /notify/result/<notify_id>` (or just reads the frozen card).
 *
 *   GET / → plain-text help (so a `curl` from the shell reports a
 *           live server instead of 404).
 *
 * "project" must match a Feishu group name that the daemon already
 * has a chat_id binding for — usually established by sending any
 * message in that group at least once after the daemon started. Run
 * `bun scripts/test-inject.ts "hi"` from the project root if you
 * need to seed the binding without leaving the keyboard.
 */

import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { log, logError } from './log'
import { ConfigError } from './config-error'
import { isLoopback, isLoopbackHost } from './network-proxy'
import * as feishu from './feishu'
import { formatFeishuError, redactMemberIds } from './feishu-errors'
import { FeishuRequestError } from './feishu-retry'
import { agentVisibleText, redactFeishuDiagnostic } from './agent-visible-text'
import { CARD_JSON_MAX_BYTES, CARD_JSON_SAFE_BYTES, downgradeExternalImagesForCardKit, sanitizeMarkdownForCardKit, serializedCardBytes } from './cards/elements'
import { escapeInlineMarkdown } from './cards/account-usage'
import { boundedResultBytes } from './cards/task-content'
import {
  buildNotifyResult,
  get as getCallback,
  register as registerCallback,
  type NotifyButton,
  type NotifyRegistration,
  type NotifyReplyState,
} from './notify-callbacks'

export type Level = 'info' | 'warn' | 'error'
const VALID_LEVELS: ReadonlySet<Level> = new Set(['info', 'warn', 'error'])

export type ButtonType = 'default' | 'primary' | 'danger'
const VALID_BUTTON_TYPES: ReadonlySet<ButtonType> = new Set(['default', 'primary', 'danger'])
/** Button id charset/length — kept tight so it survives round-tripping
 * through Feishu's `value` payload and is safe to echo in logs/toasts. */
const BUTTON_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
/** Button label length cap. Generous (not 1-2 chars) because each button
 * owns its full-width row and may carry a short phrase; a paragraph-long
 * label is a caller mistake worth rejecting rather than rendering. */
const BUTTON_TEXT_MAX = 64
const MIXED_INTERACTION_ERROR = '"buttons" and "allow_reply":true are mutually exclusive; choose button selection or text reply'
const MAX_BODY_BYTES = 4 * 1024 * 1024
const MAX_CARD_COMPONENTS = 200

export interface ParsedButton {
  id: string
  text: string
  type: ButtonType
}

/** Value payload baked into every notify button — routes the click back
 * to this notify's registration in `handleCardAction`. */
interface NotifyActionValue {
  kind: 'notify_callback'
  notify_id: string
  button_id: string
}

/** Post-click card state. The card transitions through these as a click
 * is processed, replacing the button row with a status marker:
 *   - `processing` (push mode only): click received, push in flight
 *   - `delivered`: push acked 2xx → final success marker
 *   - `failed`: push rejected/timeout → inline failure reason
 *   - `unknown`: interrupted dispatch or failed durable local confirmation
 *                leaves delivery uncertain — freeze and forbid automatic retry
 *   - `done`: pull / display-only mode — no push, freeze on the verdict
 * `operatorOpenId` is carried in the callback payload for the caller's
 * audit; the card itself shows only the choice + status. */
export type NotifyResolutionStatus = 'processing' | 'delivered' | 'failed' | 'cancelled' | 'unknown' | 'done'
export interface NotifyResolution {
  status: NotifyResolutionStatus
  buttonId?: string
  kind?: 'text'
  text: string
  operatorOpenId: string
  /** Failure reason — only when `status === 'failed'`. */
  detail?: string
  /** Caller's reply (push mode, `delivered` only) — the text the caller
   * returned in its 2xx callback response. Rendered as its own line on
   * the final card so the caller can report an outcome. Feishu markdown
   * is allowed (caller can format). */
  reply?: string
}

export function buildNotifyCard(opts: {
  title: string
  text: string
  level: Level
  /** Uploaded images, in insertion order. `key==''` marks an upload
   * failure — rendered as an inline red error so the caller sees it. */
  images?: Array<{ key: string; src: string; error?: string }>
  /** Interactive buttons. Rendered as an equal-weight column_set row.
   * Requires `notifyId` so each button's `value` carries the routing
   * payload back to the click handler. */
  buttons?: ParsedButton[]
  /** Text-reply mode. Mutually exclusive with nonempty buttons. */
  allowReply?: boolean
  notifyId?: string
  /** Post-click status marker — replaces the button row. See
   * {@link NotifyResolutionStatus} for the transitions. */
  resolution?: NotifyResolution
}): object {
  if (opts.allowReply && opts.buttons?.length) throw new Error(MIXED_INTERACTION_ERROR)
  const template = opts.level === 'error' ? 'red'
    : opts.level === 'warn' ? 'yellow'
    : 'blue'
  const emoji = opts.level === 'error' ? '❌'
    : opts.level === 'warn' ? '⚠️'
    : '🔔'
  const interactive = !!((opts.buttons?.length || opts.allowReply) && opts.notifyId)
  const d = new Date()
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const elements: object[] = []
  const failedImages: Array<{ content: string }> = []
  for (const img of opts.images ?? []) {
    if (img.key) {
      // Card JSON 2.0 图片组件 tag 固定为 "img"(非 "image"),alt 为必填 struct。
      elements.push({ tag: 'img', img_key: img.key, alt: { tag: 'plain_text', content: 'screenshot' } })
    } else {
      // No silent fallback: surface the failed upload inline so the caller
      // knows which local image never made it onto the card.
      const detail = img.error ? `\n${notifyPreview(img.error, 4_000)}` : ''
      const note = { tag: 'markdown', content: `<font color='red'>📷 图片上传失败: ${notifyPreview(img.src, 2_000)}${detail}</font>` }
      elements.push(note)
      failedImages.push(note)
    }
  }
  // opts.text 用只降图片、不转义 HTML 的变体:notify 调用方会主动用 <font color='...'>
  // 做彩色强调(上面图片上传失败行就是这么渲染的),全量转义会把它变成字面文本。
  const bodyText = { tag: 'markdown', content: downgradeExternalImagesForCardKit(opts.text ?? '') || '_（空消息）_' }
  elements.push(bodyText)

  if (opts.resolution) {
    // Post-click status marker normally replaces the button row. A definite
    // callback failure and a reply prompt cancelled by a restart are the
    // retryable terminal states, so they keep the original controls below the
    // marker; processing/delivered/done/unknown remain non-interactive.
    const r = opts.resolution
    const label = r.kind === 'text' ? '' : escapeInlineMarkdown(r.text)
    const choice = r.kind === 'text' ? '已回复' : `已选择:${label}`
    let marker: string
    if (r.status === 'processing') {
      marker = `<font color='blue'>⏳ ${choice} · 推送中…</font>`
    } else if (r.status === 'cancelled') {
      // 只有服务重启会把主卡改成 cancelled：输入没有提交，用户需要重新点击「回复」。
      marker = `<font color='orange'>⚠️ 回复已失效${r.detail ? `（${sanitizeMarkdownForCardKit(r.detail)}）` : ''}，请重新点击「回复」 · ${hhmm}</font>`
    } else if (r.status === 'failed') {
      // 失败原因可能是飞书拒绝原文（如回复回执卡更新失败），群内展示前去掉回显的成员 ID。
      marker = `<font color='red'>⚠️ ${r.kind === 'text' ? choice : `已选:${label}`} · 回调失败:${notifyPreview(redactMemberIds(r.detail ?? '未知'), 4_000)} · ${hhmm}</font>`
    } else if (r.status === 'delivered') {
      marker = `<font color='green'>✅ ${choice} · 反馈已送达 · ${hhmm}</font>`
    } else if (r.status === 'unknown') {
      marker = `<font color='red'>⚠️ ${choice} · 送达状态未知，禁止自动重试 · ${hhmm}</font>`
    } else {
      // 'done' — pull / display-only mode (no push to acknowledge).
      marker = `<font color='green'>✅ ${choice} · ${hhmm}</font>`
    }
    elements.push({ tag: 'markdown', content: marker })
    // Caller's reply (push mode, delivered) — its own line below the
    // marker, so the caller can surface an outcome to the group.
    if (r.status === 'delivered' && r.reply) {
      elements.push({ tag: 'markdown', content: notifyPreview(r.reply, 4_000) })
    }
  }
  const canAnswer = interactive
    && (!opts.resolution || opts.resolution.status === 'failed' || opts.resolution.status === 'cancelled')
  if (canAnswer && opts.buttons?.length) {
    // One full-width column whose elements stack vertically ⇒ each
    // button gets its own row, however many there are. Avoids the
    // side-by-side crush when labels are long or there are >3 options.
    elements.push({
      tag: 'column_set',
      columns: [{
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: opts.buttons!.map((btn) => ({
          tag: 'button',
          text: { tag: 'plain_text', content: btn.text },
          type: btn.type,
          behaviors: [{
            type: 'callback',
            value: {
              kind: 'notify_callback',
              notify_id: opts.notifyId,
              button_id: btn.id,
            } as NotifyActionValue,
          }],
        })),
      }],
    })
  }

  elements.push({ tag: 'hr' })
  elements.push({ tag: 'markdown', content: `<font color='grey'>via notify · ${hhmm}</font>` })
  if (canAnswer && opts.allowReply) {
    // Text-reply cards have one fixed control at the bottom, after the footer.
    elements.push({ tag: 'column_set', columns: [{
      tag: 'column', width: 'weighted', weight: 1,
      elements: [{
        tag: 'button', text: { tag: 'plain_text', content: '回复' }, type: 'primary',
        behaviors: [{ type: 'callback', value: { kind: 'notify_reply', notify_id: opts.notifyId } }],
      }],
    }] })
  }
  const card = {
    schema: '2.0',
    // update_multi so the post-click resolved card propagates to every
    // member of the group, not just the clicker. Set only when the card
    // is actually interactive — plain one-shot cards keep the empty default.
    config: interactive ? { update_multi: true } : {},
    header: {
      title: { tag: 'plain_text', content: `${emoji} ${opts.title}` },
      template,
    },
    body: { elements },
  }
  if (failedImages.length && serializedCardBytes(card) > CARD_JSON_MAX_BYTES) {
    // The HTTP response still lists every failed upload and its diagnostic.
    for (const note of failedImages) note.content = "<font color='red'>📷 图片上传失败，原因过长已省略</font>"
  }
  if (!opts.resolution || serializedCardBytes(card) <= CARD_JSON_MAX_BYTES) return card

  // The original notification fit. Adding the result (especially an error
  // beside retry buttons) may not. Keep the result and all live controls.
  bodyText.content = ''
  if (serializedCardBytes(card) > CARD_JSON_SAFE_BYTES && Buffer.byteLength(opts.title) > 1_000) {
    card.header.title.content = `${emoji} 通知反馈（原标题过长，已省略）`
  }
  if (opts.images?.length && serializedCardBytes(card) > CARD_JSON_SAFE_BYTES) {
    elements.splice(0, opts.images.length)
    bodyText.content = '_卡片容量不足，原通知图片已省略。_\n'
  }
  const budget = CARD_JSON_SAFE_BYTES - serializedCardBytes(card)
  if (budget >= 200) {
    // Sanitize as an excerpt so a cut inside the caller's <font> markup
    // cannot swallow the receipt or trigger a mention a second time.
    bodyText.content += boundedResultBytes(opts.text, budget, sanitizeMarkdownForCardKit, '_通知原文过长，已截断。_')
  } else {
    bodyText.content += '_卡片容量不足，原文已省略。_'
  }
  if (canAnswer && serializedCardBytes(card) > CARD_JSON_MAX_BYTES) {
    // Even with the body gone, the controls alone can fill a card. Restore
    // the original question in full and put a short status in its footer.
    const initial = buildNotifyCard({ ...opts, resolution: undefined }) as typeof card
    const footer = initial.body.elements.at(opts.allowReply ? -2 : -1) as typeof bodyText
    footer.content = opts.resolution.status === 'cancelled' ? '⚠️ 回复已失效，可重新回复' : '⚠️ 回调失败，可重新选择'
    return initial
  }
  return card
}

/** Only the rendered preview is bounded. Dispatch and the stored result keep
 * the complete input, even when escaping it would exceed Feishu's card limit. */
function notifyPreview(text: string, bytes: number): string {
  return boundedResultBytes(text, bytes, sanitizeMarkdownForCardKit, '_内容过长，卡片仅显示部分文字。_')
}

/** A separate message owns the input conversation; the notification itself
 * remains recognizable while this card changes from waiting to a receipt. */
export function buildNotifyReplyCard(
  reg: NotifyRegistration,
  state: NotifyReplyState,
  resolution?: { status: NotifyResolutionStatus; detail?: string; reply?: string },
): object {
  const status = resolution?.status ?? state.status
  const labels: Record<string, string> = {
    waiting: '等待用户输入', sending: '正在发送回复', processing: '正在发送回复',
    delivered: '回复已送达', done: '回复已记录', failed: '回复发送失败',
    cancelled: '已取消回复', unknown: '回复送达状态未知',
  }
  const elements: object[] = [{ tag: 'markdown', content: `通知：${notifyPreview(reg.title, 2_000)}` }]
  if (state.response) elements.push({ tag: 'markdown', content: notifyPreview(state.response.text, 17_000) })
  if (status === 'waiting') {
    const mention = state.openId ? `<at id=${state.openId}></at> ` : ''
    elements.push({ tag: 'markdown', content: `${mention}请在群里发送一条文字消息作为回复。\n你的下一条文字优先用于这条通知，完成后再回答 Agent 的提问。点击其他通知的「回复」会放弃本次回复；群控制命令仍然优先。` })
    elements.push({ tag: 'button', text: { tag: 'plain_text', content: '取消回复' }, type: 'default',
      behaviors: [{ type: 'callback', value: { kind: 'notify_reply_cancel', notify_id: reg.notifyId, reply_id: state.id } }],
    })
  }
  if (status === 'cancelled' && state.cancelReason === 'switched') {
    elements.push({ tag: 'markdown', content: '已切换到另一条通知，本次回复已放弃。' })
  }
  const expiredByRestart = status === 'cancelled' && state.cancelReason === 'restart'
  if (expiredByRestart) {
    elements.push({ tag: 'markdown', content: '服务重启，本次回复已失效，尚未提交任何内容。请点击原通知的「回复」按钮后重新输入。' })
  }
  const detail = resolution?.detail ?? state.error
  if (detail) elements.push({ tag: 'markdown', content: `<font color='red'>${notifyPreview(redactMemberIds(detail), 4_000)}</font>` })
  if (status === 'failed') elements.push({ tag: 'markdown', content: '请点击原通知的「回复」按钮后重新输入。' })
  if (status === 'unknown') elements.push({ tag: 'markdown', content: '无法确认是否已送达，请联系通知发起方核实；已禁止自动重试。' })
  if (resolution?.reply) elements.push({ tag: 'markdown', content: notifyPreview(resolution.reply, 4_000) })
  return {
    schema: '2.0', config: { update_multi: true },
    header: {
      title: { tag: 'plain_text', content: expiredByRestart ? '回复已失效（服务重启）' : labels[status] },
      template: status === 'failed' || status === 'unknown' ? 'red'
        : status === 'delivered' || status === 'done' ? 'green' : 'blue',
    },
    body: { elements },
  }
}

/** Validate the `buttons` array from the request body. Returns the
 * parsed buttons or a single `{error}` — never throws, never coerces
 * bad input into a "safe" default. Empty array ⇒ no buttons (caller
 * treats as absent). */
export function parseButtons(raw: unknown): { buttons?: ParsedButton[]; error?: string } {
  if (raw === undefined || raw === null) return { buttons: [] }
  if (!Array.isArray(raw)) return { error: '"buttons" must be an array' }
  if (raw.length === 0) return { buttons: [] }
  // The complete card's component and byte limits are checked after parsing.
  const seen = new Set<string>()
  const out: ParsedButton[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') return { error: 'each button must be an object' }
    const id = String((entry as any).id ?? '').trim()
    const text = String((entry as any).text ?? '').trim()
    if (!BUTTON_ID_RE.test(id)) {
      return { error: `button id "${id.slice(0, 32)}" invalid (need ^[A-Za-z0-9_-]{1,64}$)` }
    }
    if (!text) return { error: `button "${id}" missing text` }
    if (text.length > BUTTON_TEXT_MAX) {
      return { error: `button "${id}" text > ${BUTTON_TEXT_MAX} chars` }
    }
    if (seen.has(id)) return { error: `button id "${id}" duplicated` }
    seen.add(id)
    const typeRaw = String((entry as any).type ?? 'default').toLowerCase()
    const type: ButtonType = VALID_BUTTON_TYPES.has(typeRaw as ButtonType)
      ? (typeRaw as ButtonType)
      : 'default'
    out.push({ id, text, type })
  }
  return { buttons: out }
}

/** Validate the `callback` URL — must be loopback HTTP, matching the
 * "本机内的 http" contract. Non-loopback / https / garbage ⇒ `{error}`
 * with the actual reason; never silently widened. */
export function parseCallbackUrl(raw: unknown): { url?: string; error?: string } {
  if (raw === undefined || raw === null) return {}  // absent — caller decides if that's allowed
  const s = String(raw).trim()
  if (!s) return {}
  let u: URL
  try { u = new URL(s) } catch { return { error: `"callback" bad URL: "${s.slice(0, 64)}"` } }
  if (u.protocol !== 'http:') {
    return { error: `"callback" must be http (本机内), got "${u.protocol}"` }
  }
  // `URL.hostname` keeps the brackets for IPv6 ("[::1]"); strip them so
  // the loopback set matches the bare address.
  const h = u.hostname.replace(/^\[|]$/g, '')
  if (h !== '127.0.0.1' && h !== 'localhost' && h !== '::1') {
    return { error: `"callback" must be loopback (本机内), got "${u.hostname}"` }
  }
  return { url: s }
}

/** /notify 的错误响应任何本机进程（包括后端 Agent）都能读到：在 redactMemberIds 之外，
 * 按 Agent 可见文本同一口径替换邮箱、oc_/om_ 等 IM ID 与绝对路径，并保留 log_id。 */
export function notifyVisibleError(error: unknown): string {
  return redactFeishuDiagnostic(redactMemberIds(formatFeishuError(error)))
}

export interface NotifyOptions {
  bind: string
  port: number
  extraHandler?: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>
}

/**
 * Reaching this port is treated as the owner's own request, and a browser breaks that:
 * any page can send a no-preflight POST to a loopback address. Browsers always attach
 * `Origin` to such a request, while the local callers this server exists for (curl,
 * scripts, agents, Node/Bun/Python clients) send none. A page served from loopback
 * itself remains a local caller.
 */
export function isCrossOriginBrowserRequest(headers: IncomingHttpHeaders): boolean {
  if (headers['sec-fetch-site'] === 'cross-site') return true
  const origin = headers.origin
  if (origin === undefined) return false
  // `null` (sandboxed frames, file: pages) and malformed values are not local origins.
  try { return !isLoopback(new URL(String(origin))) } catch { return true }
}

/**
 * DNS rebinding: a page whose own name re-resolves to 127.0.0.1 reaches this port as a
 * same-origin request (a GET carries no `Origin`; `Sec-Fetch-Site` is same-origin), but its
 * `Host` still names that domain. Local callers address the port by a loopback address or
 * `localhost`; a request without `Host` (HTTP/1.0) does not come from a browser.
 */
export function isLoopbackHostHeader(host: string | undefined): boolean {
  if (host === undefined) return true
  if (!/^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::\d{1,5})?$/.test(host)) return false
  try { return isLoopbackHost(new URL(`http://${host}/`)) } catch { return false }
}

/** `[notify]` 端口承载 /notify 与 Agent API，Agent 拿到的也是这个地址：监听不了就不能启动。只写配置的回环地址、
 * 端口与系统错误码，启动入口可以原样输出（不含路径与凭据）。 */
export function notifyListenError(bind: string, port: number, error: unknown): ConfigError {
  const raw = (error as { code?: unknown } | null)?.code
  const code = typeof raw === 'string' && /^E[A-Z0-9_]{1,30}$/.test(raw) ? raw : 'MISS'
  const reason = code === 'EADDRINUSE' ? '端口已被其他进程占用' : code === 'EACCES' ? '没有权限监听这个端口'
    : code === 'EADDRNOTAVAIL' ? '本机没有这个地址' : '监听失败'
  const address = bind.includes(':') ? `[${bind}]:${port}` : `${bind}:${port}`
  return new ConfigError(`lodestar: [notify] 无法监听 ${address}（${code}，${reason}）；/notify 与 Agent API 依赖这个端口，`
    + 'daemon 不启动。释放该端口或修改 [notify].port 后重新启动', { cause: error })
}

export interface NotifyListener {
  server: Server
  /** 开始处理请求；之前已经连上的请求等到这里才路由。 */
  serve(handlers?: Pick<NotifyOptions, 'extraHandler'>): void
}

/**
 * 先绑定、后路由：监听成功才 resolve，绑定失败（端口被占用等）以 `notifyListenError` reject。daemon 在预热之前就绑定，
 * 端口被别的进程占着时立即启动失败；请求等 `serve` 接好路由（其依赖都已就绪）才处理。
 */
export function listenNotifyServer(bind: string, port: number): Promise<NotifyListener> {
  let route!: (handlers: Pick<NotifyOptions, 'extraHandler'>) => void
  const routed = new Promise<Pick<NotifyOptions, 'extraHandler'>>(resolve => { route = resolve })
  // node:http instead of Bun.serve so the same source runs on both
  // Bun (dev: `bun daemon.ts`) and Node (prod: `npm i -g @leviyuan/lodestar`).
  // Bun has full node:http compat so dev behavior is byte-for-byte preserved.
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      // Routing only needs the request target. Never let an untrusted Host
      // header escape the async error boundary and crash the HTTP listener.
      const work = routed.then(async handlers => {
        let url: URL
        try { url = new URL(req.url ?? '/', 'http://localhost') }
        catch {
          res.statusCode = 400
          res.end('bad request URL')
          return
        }
        if (!isLoopbackHostHeader(req.headers.host)) {
          log('notify.request.host_rejected')
          res.statusCode = 403
          res.setHeader('content-type', 'text/plain; charset=utf-8')
          res.end('requests must address this server by a loopback host')
          return
        }
        if (isCrossOriginBrowserRequest(req.headers)) {
          log('notify.request.cross_origin_rejected')
          res.statusCode = 403
          res.setHeader('content-type', 'text/plain; charset=utf-8')
          res.end('cross-origin requests are not accepted')
          return
        }
        if (!await handlers.extraHandler?.(req, res, url)) await handleNotifyRequest(req, res)
      })
      work.catch((err: any) => {
        logError('notify.handler.failed', err)
        if (!res.headersSent) {
          res.statusCode = 500
          res.setHeader('content-type', 'text/plain; charset=utf-8')
          res.end(err instanceof FeishuRequestError ? notifyVisibleError(err) : 'internal error')
        } else {
          try { res.end() } catch {}
        }
      })
    })
    const bindFailed = (err: unknown) => {
      logError('notify.server.bind_failed', err)
      reject(notifyListenError(bind, port, err))
    }
    server.on('error', bindFailed)
    try {
      server.listen(port, bind, () => {
        server.off('error', bindFailed)
        // 监听之后的错误（如 accept 失败）只记日志，监听照常。
        server.on('error', (err: Error) => logError('notify.server.failed', err))
        log('notify.server.ready')
        resolve({ server, serve: handlers => route(handlers ?? {}) })
      })
    } catch (e) { bindFailed(e) }
  })
}

/** 绑定并立即路由（测试与不需要分两步的调用方）。 */
export async function startNotifyServer(opts: NotifyOptions): Promise<Server> {
  const listener = await listenNotifyServer(opts.bind, opts.port)
  listener.serve({ extraHandler: opts.extraHandler })
  return listener.server
}

export async function handleNotifyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  transport: Pick<typeof feishu, 'sanitizeSessionName' | 'chatIdForSession' | 'uploadImageKey' | 'sendCard'> = feishu,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost')

  const sendText = (status: number, body: string): void => {
    res.statusCode = status
    res.setHeader('content-type', 'text/plain; charset=utf-8')
    res.end(body)
  }
  const sendJson = (status: number, obj: object): void => {
    res.statusCode = status
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(obj))
  }

  if (req.method === 'GET' && url.pathname === '/') {
    return sendText(200,
      'lodestar notify\n' +
      'POST /notify        body={project,text,title?,level?,images?,buttons?,allow_reply?,callback?}  → push card to the project\'s bound conversation\n' +
      'GET  /notify/result/<notify_id>  → poll a button choice or text reply (pull mode, no callback server)\n' +
      'levels: info|warn|error (default info); images=[/abs/*.png] uploaded + embedded, failed uploads listed in the 200 response as image_errors\n' +
      'card types: plain (neither field), selection (buttons), text reply (allow_reply:true); do not combine buttons and allow_reply:true\n' +
      'all types support text + images; callback=http://127.0.0.1:PORT/path optional for selection/reply (push) — omit to poll\n')
  }
  // Pull mode: stateless callers retrieve a button card's verdict
  // without running a callback server. Returns resolved:false while
  // pending; the chosen button + operator once a click froze the card.
  if (req.method === 'GET' && url.pathname.startsWith('/notify/result/')) {
    let id: string
    try { id = decodeURIComponent(url.pathname.slice('/notify/result/'.length)).trim() }
    catch { return sendText(400, 'invalid notify_id encoding') }
    if (!id) return sendText(400, 'missing notify_id in path')
    const reg = getCallback(id)
    if (!reg) return sendJson(404, { error: 'unknown notify_id', notify_id: id })
    return sendJson(200, buildNotifyResult(reg))
  }
  if (req.method !== 'POST' || url.pathname !== '/notify') {
    return sendText(405, 'use POST /notify')
  }

  let raw = ''
  let bytes = 0
  // IncomingMessage's decoder preserves multibyte characters across chunks.
  req.setEncoding('utf8')
  for await (const chunk of req) {
    bytes += Buffer.byteLength(chunk)
    if (bytes <= MAX_BODY_BYTES) raw += chunk
    else raw = ''
  }
  if (bytes > MAX_BODY_BYTES) return sendText(413, `request body exceeds ${MAX_BODY_BYTES} bytes`)
  let body: any = {}
  try { body = JSON.parse(raw) } catch { return sendText(400, 'bad json') }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return sendText(400, 'body must be an object')
  if (body.allow_reply !== undefined && typeof body.allow_reply !== 'boolean') {
    return sendText(400, '"allow_reply" must be a boolean')
  }
  const allowReply = body.allow_reply === true

  const project = String(body.project ?? '').trim()
  const text = String(body.text ?? '')
  const titleRaw = String(body.title ?? '').trim()
  const levelRaw = String(body.level ?? 'info').toLowerCase()
  if (!project) return sendText(400, 'missing "project"')
  if (!text)    return sendText(400, 'missing "text"')

  const { buttons, error: buttonsError } = parseButtons(body.buttons)
  if (buttonsError) return sendText(400, buttonsError)
  const { url: callbackUrl, error: callbackError } = parseCallbackUrl(body.callback)
  if (callbackError) return sendText(400, callbackError)
  // Buttons + callback is the push model (daemon POSTs the click).
  // Buttons without callback is the pull / display-only model: the
  // caller polls GET /notify/result/<id>, or just reads the frozen card.
  // Either way the card must be registered so the click can freeze it.
  const hasButtons = !!(buttons && buttons.length)
  if (hasButtons && allowReply) return sendText(400, MIXED_INTERACTION_ERROR)
  const interactive = hasButtons || allowReply
  const callbackUrlOrDefault = callbackUrl ?? ''

  const level: Level = (VALID_LEVELS.has(levelRaw as Level) ? levelRaw : 'info') as Level
  const title = titleRaw || project

  const sessionName = transport.sanitizeSessionName(project)
  const chatId = transport.chatIdForSession(sessionName)
  if (!chatId) {
    log('notify.binding_missing')
    return sendText(404,
      `project "${project}" has no bound conversation — send a message in the intended Feishu conversation, then retry`)
  }

  // 300305 counts plain_text too. Base: header title, Markdown, separator,
  // footer. Images include alt, buttons include text. An interactive card
  // also needs a column set, a column and space for a retry status row.
  const components = 4 + (interactive ? 3 + 2 * (buttons?.length || 1) : 0)
  const tooLarge = () => sendText(413,
    '通知未发送。飞书卡片最多 30 KB 和 200 个组件，请精简正文、标题、图片或按钮后重试。')
  if (components > MAX_CARD_COMPONENTS || Buffer.byteLength(title) + Buffer.byteLength(text) > CARD_JSON_MAX_BYTES) {
    return tooLarge()
  }
  const imageInputs: Array<{ index: number; src: string }> = []
  if (Array.isArray(body.images)) {
    for (const [index, entry] of body.images.entries()) {
      const src = String(entry ?? '').trim()
      if (!src) continue
      imageInputs.push({ index, src })
      if (components + 2 * imageInputs.length > MAX_CARD_COMPONENTS) return tooLarge()
    }
  }
  const notifyId = interactive ? `nf_${randomUUID()}` : ''
  const common = { title, text, level, buttons, allowReply, notifyId }
  // A one-byte stand-in counts at least the image component itself. The
  // actual keys or failure notes are checked again once uploads settle.
  const initial = buildNotifyCard({ ...common, images: imageInputs.map(() => ({ key: '?', src: '' })) })
  if (serializedCardBytes(initial) > CARD_JSON_MAX_BYTES) return tooLarge()
  const images: Array<{ key: string; src: string; error?: string }> = []
  const imageErrors: Array<{ index: number; src: string; error: string }> = []
  for (const { index, src } of imageInputs) {
    let failure: unknown
    let key: string | null = null
    try {
      key = await transport.uploadImageKey(src, error => { failure = error })
    } catch (error) {
      logError('notify.image.upload_failed', error)
      failure = error
    }
    // 失败原因写在群卡片上：飞书拒绝原因可能回显成员 ID，按群内展示口径去掉。
    images.push({ key: key ?? '', src, ...(failure === undefined ? {} : { error: redactMemberIds(formatFeishuError(failure)) }) })
    // 调用方从响应里得知哪张图没上去（index 对应请求的 images 下标）；响应按 Agent 可见口径脱敏。
    if (!key) imageErrors.push({ index, src: agentVisibleText(src), error: notifyVisibleError(failure) })
  }

  const card = images.length ? buildNotifyCard({ ...common, images }) : initial
  if (images.length && serializedCardBytes(card) > CARD_JSON_MAX_BYTES) return tooLarge()
  let sendFailure: unknown
  let messageId: string | null = null
  try { messageId = await transport.sendCard(chatId, card, error => { sendFailure = error }) }
  catch (error) { sendFailure = error }
  if (!messageId) {
    logError('notify.card.send_failed', sendFailure)
    return sendText(502, `feishu sendCard failed: ${notifyVisibleError(sendFailure)}`)
  }

  const sent = {
    message_id: messageId,
    ...(notifyId ? { notify_id: notifyId } : {}),
    ...(imageErrors.length ? { image_errors: imageErrors } : {}),
  }
  if (interactive && notifyId) {
    const reg: NotifyRegistration = {
      notifyId,
      callbackUrl: callbackUrlOrDefault,
      chatId,
      messageId,
      project,
      title,
      text,
      level,
      imageKeys: images,
      buttons: buttons as NotifyButton[],
      allowReply,
      createdAt: Date.now(),
    }
    try { registerCallback(reg) }
    catch {
      // saveCallbacks logged the failure. Do not echo filesystem details or
      // invite a second POST: the original card and its live binding exist.
      return sendJson(500, {
        ok: false, sent: true, ...sent,
        error: '通知已发出，交互状态保存失败，服务重启后可能失效。请勿重复发送。',
      })
    }
  }

  // Never echo the conversation id: /notify is reachable by any local
  // process, including a backend Agent. The card is sent, so failed images
  // stay a 200 (a resend would duplicate the card) and are listed instead.
  sendJson(200, { ok: true, ...sent })
}

// Daemon-side handle to rebuild a post-click card from a stored
// registration without re-deriving the param shape.
export function buildNotifyCardFromReg(
  reg: NotifyRegistration,
  resolution: NotifyResolution,
): object {
  return buildNotifyCard({
    title: reg.title,
    text: reg.text,
    level: reg.level,
    images: reg.imageKeys,
    buttons: reg.buttons,
    allowReply: reg.allowReply,
    notifyId: reg.notifyId,
    resolution,
  })
}
