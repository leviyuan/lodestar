/**
 * 扫码配好飞书 / Lark 应用：新建应用，或给已有应用补上缺的权限、事件和回调，并核对是否已经生效。
 *
 * 扫码走飞书官方的设备授权流程（RFC 8628），接口和链接参数与 `@larksuiteoapi/node-sdk` 的
 * `registerApp` 相同（测试拿两者生成的链接对比）。这里自己发请求，是因为 SDK 不读 `networkFetch`
 * 的代理设置，而且轮询时网络断一下就整个失败——这时用户可能已经在手机上把应用建好了。
 *
 * 安装向导在 config.toml 出现之前就要用，这里不能导入 config.ts。
 */
import { setTimeout as sleep } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import feishuPermissions from '../docs/feishu-permissions.json'
import { accountsBaseFor, openApiBaseFor, type FeishuRegion } from './feishu-endpoint'
import { feishuErrorDetails, formatFeishuError } from './feishu-errors'
import { readFeishuResponse } from './feishu-retry'
import { networkFetch } from './network'

/** 应用需要的配置：应用身份权限、应用身份事件和卡片回调。 */
export interface FeishuAppNeeds {
  scopes: string[]
  events: string[]
  callbacks: string[]
}

/** Lodestar 用到的全部配置。权限另供开放平台「批量导入」；事件和回调要与 daemon.ts 注册的一致（setup.test.ts 核对）。 */
export const FEISHU_APP_NEEDS: FeishuAppNeeds = {
  scopes: feishuPermissions.scopes.tenant,
  events: ['im.message.receive_v1', 'im.chat.disbanded_v1', 'im.chat.member.user.deleted_v1'],
  callbacks: ['card.action.trigger'],
}

/** 读取应用自身的事件、回调和版本需要这项权限；没有它就只能核对权限。 */
const SELF_INFO_SCOPE = 'application:application:self_manage'
/** 应用还没在企业里生效：没发布过，或者在等管理员审核。 */
const APP_NOT_INSTALLED = 212100
const REQUEST_TIMEOUT_MS = 15_000

// ── 扫码 ───────────────────────────────────────────────────────────

export interface AppRegistrationOptions {
  region: FeishuRegion
  /** 要申请的配置，默认全部。 */
  needs?: FeishuAppNeeds
  /** 给这个已有应用补配置；省略时新建（用户也可以在页面里改选已有应用）。 */
  appId?: string
}

export interface AppRegistration {
  /** 用浏览器打开或在飞书里扫码的确认页。 */
  url: string
  region: FeishuRegion
  deviceCode: string
  intervalMs: number
  expiresAt: number
}

export interface RegisteredApp {
  appId: string
  appSecret: string
  region: FeishuRegion
}

const ENDED: Record<string, string> = {
  access_denied: '确认页里取消了',
  expired_token: '确认页已过期',
  invalid_grant: '确认页已失效',
}

/** 平台明确给出的结束原因（用户取消、确认页过期等），再等也不会有结果。 */
export class AppRegistrationError extends Error {
  constructor(readonly code: string, description?: unknown) {
    super(ENDED[code] ?? (typeof description === 'string' && description ? `${code}：${description}` : code))
    this.name = 'AppRegistrationError'
  }
}

async function registrationRequest(
  region: FeishuRegion, params: Record<string, string>, signal?: AbortSignal,
): Promise<Record<string, any>> {
  const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const response = await networkFetch(`${accountsBaseFor(region)}/oauth/v1/app/registration`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
    signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
  })
  const raw = await response.text()
  let data: any
  try { data = JSON.parse(raw) } catch { /* 网关错误页等，按下面的 HTTP 状态报告。 */ }
  // 协议规定「等待确认」等状态也用 HTTP 400 返回，带 error 字段的都是正常应答。
  if (typeof data?.error === 'string' || (response.ok && data && typeof data === 'object')) return data
  throw new Error(`飞书建应用接口返回 HTTP ${response.status}`)
}

/** 确认页的 `addons` 参数：JSON → gzip → base64url。`preset: false` 表示只要机器人能力和这里列出的项，
 * 不带平台默认模板里的文档、通讯录等权限。链接越短二维码越小，不写空的用户身份字段。 */
function encodeAddons(needs: FeishuAppNeeds): string {
  return gzipSync(JSON.stringify({
    preset: false,
    scopes: { tenant: needs.scopes },
    events: { items: { tenant: needs.events } },
    callbacks: { items: needs.callbacks },
  })).toString('base64url')
}

/** 申请一个确认页链接。 */
export async function startAppRegistration(options: AppRegistrationOptions): Promise<AppRegistration> {
  const begin = await registrationRequest(options.region, {
    action: 'begin', archetype: 'PersonalAgent', auth_method: 'client_secret', request_user_info: 'open_id',
  })
  if (begin.error) throw new AppRegistrationError(begin.error, begin.error_description)
  if (typeof begin.device_code !== 'string' || typeof begin.verification_uri_complete !== 'string') {
    throw new Error('飞书没有返回确认页链接')
  }
  const url = new URL(begin.verification_uri_complete)
  url.searchParams.set('from', 'sdk')
  url.searchParams.set('tp', 'sdk')
  if (options.appId) url.searchParams.set('clientID', options.appId)
  else url.searchParams.set('name', 'Lodestar')
  url.searchParams.set('addons', encodeAddons(options.needs ?? FEISHU_APP_NEEDS))
  return {
    url: url.href,
    region: options.region,
    deviceCode: begin.device_code,
    intervalMs: (begin.interval ?? 5) * 1000,
    expiresAt: Date.now() + (begin.expires_in ?? 600) * 1000,
  }
}

/** 等用户在确认页里点完，返回应用凭据。网络断开时继续等到确认页过期，连续失败 3 次用 `onTrouble` 说一声。 */
export async function waitForRegisteredApp(
  registration: AppRegistration, options: { signal?: AbortSignal; onTrouble?: (reason: string) => void } = {},
): Promise<RegisteredApp> {
  const { signal } = options
  let { region, intervalMs } = registration
  let failures = 0
  while (true) {
    await sleep(intervalMs, undefined, { signal })
    if (Date.now() >= registration.expiresAt) throw new AppRegistrationError('expired_token')
    let poll: Record<string, any>
    try {
      poll = await registrationRequest(region, { action: 'poll', device_code: registration.deviceCode }, signal)
      // Lark 用户在同一个链接里确认，凭据要到 Lark 那边取。
      if (region === 'feishu' && poll.user_info?.tenant_brand === 'lark') {
        region = 'lark'
        poll = await registrationRequest(region, { action: 'poll', device_code: registration.deviceCode }, signal)
      }
      failures = 0
    } catch (error) {
      signal?.throwIfAborted()
      if (++failures === 3) options.onTrouble?.(feishuErrorDetails(error).message)
      continue
    }
    if (poll.client_id && poll.client_secret) return { appId: poll.client_id, appSecret: poll.client_secret, region }
    if (poll.error === 'slow_down') intervalMs += 5000
    else if (poll.error && poll.error !== 'authorization_pending') throw new AppRegistrationError(poll.error, poll.error_description)
  }
}

// ── 核对 ───────────────────────────────────────────────────────────

export interface FeishuAppCredentials {
  appId: string
  appSecret: string
  /** 同 `[feishu].domain`：缺省飞书，`lark`，或私有化部署的 https 源站。 */
  domain?: string
}

export interface FeishuAppCheck {
  /** 还没生效的配置；三项都空就是全部就绪。 */
  missing: FeishuAppNeeds
  /** 应用还没在企业里生效，或有新版本在等企业管理员审核。 */
  awaitingApproval: boolean
}

export async function tenantAccessToken(app: FeishuAppCredentials): Promise<string> {
  const response = await networkFetch(`${openApiBaseFor(app.domain)}/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app_id: app.appId, app_secret: app.appSecret }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const data = await readFeishuResponse(response, '飞书凭据校验')
  if (!data.tenant_access_token) throw new Error(`缺少 tenant_access_token：${formatFeishuError(data)}`)
  return data.tenant_access_token
}

export function isAppReady(check: FeishuAppCheck): boolean {
  return Object.values(check.missing).every(items => items.length === 0)
}

/** 查询已经生效的权限、事件和回调，返回还缺的。读不到事件和回调时（缺应用信息权限）按都没有处理。 */
export async function checkFeishuApp(app: FeishuAppCredentials): Promise<FeishuAppCheck> {
  const base = `${openApiBaseFor(app.domain)}/application/v6`
  const headers = { authorization: `Bearer ${await tenantAccessToken(app)}` }
  const get = async (path: string, label: string): Promise<any> => (await readFeishuResponse(
    await networkFetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }), label)).data

  let granted: string[]
  try {
    const { scopes } = await get('/scopes', '查询应用权限')
    granted = (scopes as any[] ?? []).filter(scope => scope.scope_type === 'tenant' && scope.grant_status === 1)
      .map(scope => scope.scope_name)
  } catch (error) {
    if (feishuErrorDetails(error).code === APP_NOT_INSTALLED) return { missing: FEISHU_APP_NEEDS, awaitingApproval: true }
    throw error
  }

  let events: string[] = [], callbacks: string[] = [], awaitingApproval = false
  if (granted.includes(SELF_INFO_SCOPE)) {
    const { app: info } = await get('/applications/me?lang=zh_cn', '查询应用信息')
    awaitingApproval = !!info.unaudit_version_id
    if (info.callback_info?.callback_type === 'websocket') callbacks = info.callback_info.subscribed_callbacks ?? []
    if (info.online_version_id) {
      const { app_version: version } = await get(`/applications/me/app_versions/${info.online_version_id}?lang=zh_cn`, '查询应用版本')
      events = (version.event_infos as any[] ?? []).map(event => event.event_type)
    }
  }
  const lacking = (needed: string[], have: string[]): string[] => needed.filter(item => !have.includes(item))
  return {
    missing: {
      scopes: lacking(FEISHU_APP_NEEDS.scopes, granted),
      events: lacking(FEISHU_APP_NEEDS.events, events),
      callbacks: lacking(FEISHU_APP_NEEDS.callbacks, callbacks),
    },
    awaitingApproval,
  }
}

/** 刚确认完的配置要过几秒才查得到，没齐就再等等。 */
export async function settledFeishuAppCheck(app: FeishuAppCredentials, retryMs = 3000): Promise<FeishuAppCheck> {
  for (let attempt = 1; ; attempt++) {
    const check = await checkFeishuApp(app)
    if (isAppReady(check) || attempt === 5) return check
    await sleep(retryMs)
  }
}
