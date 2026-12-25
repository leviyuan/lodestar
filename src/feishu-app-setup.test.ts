import { afterEach, expect, test } from 'bun:test'
import { gunzipSync } from 'node:zlib'
import { defaultHttpInstance, registerApp } from '@larksuiteoapi/node-sdk'
import {
  AppRegistrationError, checkFeishuApp, FEISHU_APP_NEEDS, isAppReady, settledFeishuAppCheck, startAppRegistration,
  waitForRegisteredApp, type AppRegistration,
} from './feishu-app-setup'

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

interface Call { url: string; body: string }

/** 用 `reply` 应答所有请求，返回请求记录。 */
function serve(reply: (call: Call) => unknown): Call[] {
  const calls: Call[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), body: String(init?.body ?? '') }
    calls.push(call)
    const result = reply(call)
    return result instanceof Response ? result : Response.json(result)
  }) as typeof fetch
  return calls
}

// ── 扫码 ───────────────────────────────────────────────────────────

const BEGIN = {
  device_code: 'device', user_code: 'ABCD-EFGH', interval: 5, expires_in: 3600,
  verification_uri_complete: 'https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH',
}
const PENDING = (): Response => Response.json({ error: 'authorization_pending', error_description: 'pending' }, { status: 400 })
const DONE = { client_id: 'cli_new', client_secret: 'new-secret', user_info: { open_id: 'ou_user', tenant_brand: 'feishu' } }

function registration(overrides: Partial<AppRegistration> = {}): AppRegistration {
  return { url: '', region: 'feishu', deviceCode: 'device', intervalMs: 1, expiresAt: Date.now() + 60_000, ...overrides }
}

function linkParams(link: string): Record<string, unknown> {
  const { origin, pathname, searchParams } = new URL(link)
  const { addons, source: _sdkName, ...rest } = Object.fromEntries(searchParams)
  return { page: origin + pathname, ...rest, addons: JSON.parse(gunzipSync(Buffer.from(addons!, 'base64url')).toString()) }
}

/** 官方 SDK 对同样的配置发出的开始请求和生成的链接。 */
async function officialRegistration(appId?: string): Promise<{ call: Call; link: string }> {
  const { post } = defaultHttpInstance
  const stop = new AbortController()
  let call: Call | undefined, link = ''
  defaultHttpInstance.post = (async (url: string, body: string) => {
    call = { url, body }
    return BEGIN
  }) as typeof post
  try {
    await registerApp({
      appId, signal: stop.signal,
      ...(appId ? {} : { appPreset: { name: 'Lodestar' } }),
      addons: {
        preset: false,
        scopes: { tenant: FEISHU_APP_NEEDS.scopes },
        events: { items: { tenant: FEISHU_APP_NEEDS.events } },
        callbacks: { items: FEISHU_APP_NEEDS.callbacks },
      },
      onQRCodeReady: info => {
        link = info.url
        stop.abort()
      },
    }).catch(() => { /* 拿到链接就中止，不轮询。 */ })
  } finally {
    defaultHttpInstance.post = post
  }
  return { call: call!, link }
}

test('the scan link asks for the same thing as the official SDK, for a new app and for an existing one', async () => {
  for (const appId of [undefined, 'cli_existing']) {
    const official = await officialRegistration(appId)
    const calls = serve(() => BEGIN)
    const started = await startAppRegistration({ region: 'feishu', appId })
    expect(calls).toEqual([official.call])
    expect(linkParams(started.url)).toEqual(linkParams(official.link))
    expect(started).toMatchObject({ region: 'feishu', deviceCode: 'device', intervalMs: 5000 })
  }
})

test('repairing an app only asks for what it lacks, on the cloud it lives on', async () => {
  const calls = serve(() => ({ ...BEGIN, verification_uri_complete: 'https://open.larksuite.com/page/launcher?user_code=ABCD-EFGH' }))
  const needs = { scopes: [], events: ['im.chat.disbanded_v1'], callbacks: [] }
  const { url } = await startAppRegistration({ region: 'lark', appId: 'cli_existing', needs })
  expect(calls[0]!.url).toBe('https://accounts.larksuite.com/oauth/v1/app/registration')
  expect(linkParams(url)).toMatchObject({
    page: 'https://open.larksuite.com/page/launcher', clientID: 'cli_existing',
    addons: { preset: false, scopes: { tenant: [] }, events: { items: { tenant: ['im.chat.disbanded_v1'] } }, callbacks: { items: [] } },
  })
})

test('waiting for the scan survives pending answers and a broken network', async () => {
  const broken = (message: string) => (): never => { throw new Error(message) }
  // 应答一次就重新计数，连续第 3 次失败才说，而且只说一次。
  const replies: Array<() => unknown> = [
    broken('first outage'), broken('first outage'), PENDING,
    broken('second outage'), () => new Response('<html>bad gateway</html>', { status: 502 }), broken('connection refused'), broken('still down'),
    PENDING, () => DONE,
  ]
  const calls = serve(() => replies.shift()!())
  const trouble: string[] = []
  expect(await waitForRegisteredApp(registration(), { onTrouble: reason => trouble.push(reason) }))
    .toEqual({ appId: 'cli_new', appSecret: 'new-secret', region: 'feishu' })
  expect(trouble).toEqual(['connection refused'])
  expect(new Set(calls.map(call => call.url))).toEqual(new Set(['https://accounts.feishu.cn/oauth/v1/app/registration']))
  expect(calls.at(-1)!.body).toBe('action=poll&device_code=device')
})

test('a Lark user confirms the same link and the credentials come from the Lark host', async () => {
  const calls = serve(({ url }) => url.includes('larksuite')
    ? { ...DONE, user_info: { tenant_brand: 'lark' } }
    : { client_id: 'cli_new', user_info: { tenant_brand: 'lark' } })
  expect(await waitForRegisteredApp(registration())).toEqual({ appId: 'cli_new', appSecret: 'new-secret', region: 'lark' })
  expect(calls.map(call => new URL(call.url).host)).toEqual(['accounts.feishu.cn', 'accounts.larksuite.com'])
})

test('a refused or expired scan ends the wait with the reason', async () => {
  const outcome = (wait: Promise<unknown>): Promise<unknown> => wait.then(() => undefined, error => error)
  serve(() => Response.json({ error: 'access_denied', error_description: 'denied' }, { status: 400 }))
  const denied = await outcome(waitForRegisteredApp(registration()))
  expect(denied).toBeInstanceOf(AppRegistrationError)
  expect((denied as Error).message).toBe('确认页里取消了')

  serve(() => Response.json({ error: 'server_busy', error_description: 'try later' }, { status: 400 }))
  expect((await outcome(startAppRegistration({ region: 'feishu' })) as Error).message).toBe('server_busy：try later')

  const calls = serve(PENDING)
  expect((await outcome(waitForRegisteredApp(registration({ expiresAt: Date.now() }))) as Error).message).toBe('二维码已过期')
  expect(calls).toHaveLength(0)
})

test('slow_down stretches the interval and cancelling stops the polling', async () => {
  const calls = serve(() => Response.json({ error: 'slow_down' }, { status: 400 }))
  const stop = new AbortController()
  const ended = waitForRegisteredApp(registration(), { signal: stop.signal }).then(() => 'finished', () => 'cancelled')
  await Bun.sleep(100)
  expect(calls).toHaveLength(1)
  stop.abort()
  expect(await ended).toBe('cancelled')
})

// ── 核对 ───────────────────────────────────────────────────────────

const APP = { appId: 'cli_app', appSecret: 'app-secret' }

/** 开放平台上的一个应用。 */
interface Platform {
  scopes: string[] | undefined
  events: string[]
  callbackType: string
  callbacks: string[]
  pendingVersion?: string
  notInstalled?: boolean
}
const READY: Platform = {
  scopes: FEISHU_APP_NEEDS.scopes, events: FEISHU_APP_NEEDS.events,
  callbackType: 'websocket', callbacks: FEISHU_APP_NEEDS.callbacks,
}

function platform(current: () => Platform): Call[] {
  return serve(({ url }) => {
    const { pathname } = new URL(url)
    const app = current()
    if (pathname.endsWith('/tenant_access_token/internal')) return { code: 0, tenant_access_token: 'tenant-token' }
    if (pathname.endsWith('/application/v6/scopes')) {
      if (app.notInstalled) return Response.json({ code: 212100, msg: 'app not installed' }, { status: 400 })
      if (!app.scopes) return { code: 0, data: {} }
      return { code: 0, data: { scopes: [
        ...app.scopes.map(scope_name => ({ scope_name, scope_type: 'tenant', grant_status: 1 })),
        // 只有用户身份、或还没授予的权限不算数。
        ...FEISHU_APP_NEEDS.scopes.map(scope_name => ({ scope_name, scope_type: 'user', grant_status: 1 })),
        ...FEISHU_APP_NEEDS.scopes.map(scope_name => ({ scope_name, scope_type: 'tenant', grant_status: 2 })),
      ] } }
    }
    if (pathname.endsWith('/applications/me')) {
      return { code: 0, data: { app: {
        online_version_id: 'online', unaudit_version_id: app.pendingVersion,
        callback_info: { callback_type: app.callbackType, subscribed_callbacks: app.callbacks },
      } } }
    }
    if (pathname.endsWith('/app_versions/online')) {
      return { code: 0, data: { app_version: { event_infos: app.events.map(event_type => ({ event_type })) } } }
    }
    throw new Error(`unexpected request: ${url}`)
  })
}

test('an app with every scope, event and callback online is ready', async () => {
  const calls = platform(() => READY)
  const check = await checkFeishuApp({ ...APP, domain: 'lark' })
  expect(isAppReady(check)).toBe(true)
  expect(check.awaitingApproval).toBe(false)
  expect(new Set(calls.map(call => new URL(call.url).origin))).toEqual(new Set(['https://open.larksuite.com']))
})

test('the check names exactly what is not in effect', async () => {
  platform(() => ({
    ...READY,
    scopes: FEISHU_APP_NEEDS.scopes.filter(scope => scope !== 'im:message.group_msg'),
    events: ['im.message.receive_v1', 'im.chat.disbanded_v1'],
    callbackType: 'webhook',
    pendingVersion: 'pending',
  }))
  expect(await checkFeishuApp(APP)).toEqual({
    missing: { scopes: ['im:message.group_msg'], events: ['im.chat.member.user.deleted_v1'], callbacks: ['card.action.trigger'] },
    awaitingApproval: true,
  })
})

test('without the app-information scope, events and callbacks count as missing instead of failing the check', async () => {
  const calls = platform(() => ({ ...READY, scopes: FEISHU_APP_NEEDS.scopes.filter(scope => scope !== 'application:application:self_manage') }))
  expect((await checkFeishuApp(APP)).missing).toEqual({
    scopes: ['application:application:self_manage'], events: FEISHU_APP_NEEDS.events, callbacks: FEISHU_APP_NEEDS.callbacks,
  })
  expect(calls.some(call => call.url.includes('/applications/me'))).toBe(false)

  // 一项权限都没开的应用，平台可能不返回列表。
  platform(() => ({ ...READY, scopes: undefined }))
  expect((await checkFeishuApp(APP)).missing).toEqual(FEISHU_APP_NEEDS)
})

test('an app that is not in effect yet is awaiting approval; other rejections are reported', async () => {
  platform(() => ({ ...READY, notInstalled: true }))
  expect(await checkFeishuApp(APP)).toEqual({ missing: FEISHU_APP_NEEDS, awaitingApproval: true })

  serve(({ url }) => url.endsWith('/internal') ? { code: 0, tenant_access_token: 'tenant-token' }
    : Response.json({ code: 99991663, msg: 'invalid token' }, { status: 400, headers: { 'x-tt-logid': 'request-id' } }))
  const failure = await checkFeishuApp(APP).then(() => undefined, error => error as Error)
  expect(failure?.message).toMatch(/查询应用权限.*code=99991663.*log_id=request-id/)
})

test('a fresh confirmation is checked again until the platform has caught up', async () => {
  let checks = 0
  platform(() => ({ ...READY, events: ++checks > 4 ? READY.events : [] }))
  expect(isAppReady(await settledFeishuAppCheck(APP, 1))).toBe(true)

  let requests = 0
  platform(() => {
    requests++
    return { ...READY, notInstalled: true }
  })
  expect((await settledFeishuAppCheck(APP, 1)).awaitingApproval).toBe(true)
  // 每次核对 2 个请求，最多 5 次。
  expect(requests).toBe(10)
})
