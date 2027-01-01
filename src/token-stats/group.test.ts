import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_PROVIDERS } from '../agent-process'
import { takeUnreadableStateNotices } from '../state-store'
import { GroupTpmIndex, type TpmScope } from './group'
import type { TpmInput } from './scan'
import { TpsCounter, TPM_HISTORY_MS } from './tpm'

test('only recent group bindings survive a reload, without persisting names, paths or raw native IDs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'group-tpm-'))
  const file = join(dir, 'groups.json')
  const now = Date.now()
  let scope: TpmScope = []
  const scan = async (input: TpmInput) => {
    scope = input.scope!
    return new TpsCounter(input.asOf).snapshot()
  }
  try {
    const index = new GroupTpmIndex(file, scan)
    const main = index.group('private-project', 'private-chat')
    const empty = await main.read()
    expect(empty?.total).toEqual([0, 0, 0, 0])
    expect(empty?.providers).toEqual(AGENT_PROVIDERS.map(provider =>
      ({ provider, rates: [0, 0, 0, 0], partial: false })))
    expect(readdirSync(dir)).toEqual([])
    main.remember('codex', 'native-main', now - 1000)
    main.remember('codex', 'native-main', now)
    main.remember('claude', 'native-claude', 0)
    index.group('private-project*temp', 'private-temp').remember('dsh', 'native-temp', now)
    const serialized = readFileSync(file, 'utf8')
    expect(serialized).not.toMatch(/private-|native-/)
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    const reloaded = new GroupTpmIndex(file, scan)
    const group = reloaded.group('private-project', 'private-chat')
    await group.read()
    expect(scope.map(({ provider, since }) => [provider, since])).toEqual([['codex', now - 1000], ['claude', 0]])
    const next = reloaded.group('private-project', 'another-chat')
    next.remember('codex', 'native-main', 0)
    await next.read()
    expect(scope).toHaveLength(1)
    expect(scope[0].since).toBeGreaterThanOrEqual(now)
    await group.read()
    expect(scope.map(s => s.provider)).toEqual(['claude'])
    const old = JSON.parse(readFileSync(file, 'utf8'))
    for (const item of old.bindings) { item.since = 0; item.seen = now - TPM_HISTORY_MS * 2 }
    writeFileSync(file, JSON.stringify(old))
    const renewed = new GroupTpmIndex(file, scan).group('private-project', 'private-chat')
    renewed.remember('agy', 'new', now)
    await renewed.read()
    expect(scope.map(s => s.provider)).toEqual(['agy'])
    expect(JSON.parse(readFileSync(file, 'utf8')).bindings).toHaveLength(1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a damaged group index stays intact until a new binding is saved and is never treated as complete history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'group-tpm-'))
  const file = join(dir, 'groups.json')
  try {
    writeFileSync(file, '{"version":1,"bindings":[{}]}')
    const index = new GroupTpmIndex(file, async input => new TpsCounter(input.asOf).snapshot())
    const group = index.group('project', 'chat')
    expect(await group.read()).toBeNull()
    expect(readdirSync(dir)).toEqual(['groups.json'])
    group.remember('codex', 'session', 0)
    const backup = readdirSync(dir).find(name => name.startsWith('groups.json.unreadable-'))
    expect(readFileSync(join(dir, backup!), 'utf8')).toBe('{"version":1,"bindings":[{}]}')
    expect((await group.read())?.partial).toBe(true)
    expect(takeUnreadableStateNotices().some(message => message.includes('群用量索引'))).toBe(true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
