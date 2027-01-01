import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tokenStatsPanelPath } from '../paths'
import { digest } from './archive'
import { GroupTpmIndex, warmPanelTpm } from './group'
import { PanelTpmCache } from './panel-cache'
import type { TpmScanResult } from './tpm'

function example(asOf: number): TpmScanResult {
  return {
    asOf, total: [20, 10, 5, 1], partial: false, sessions: [{ rate: 20, partial: false }],
    models: [{ model: 'gpt-5.4', rates: [20, 10, 5, 1] }],
  }
}

test('no per-minute snapshot can supply per-second device or session rates after upgrading', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'panel-output-'))
  try {
    const groups = join(dir, 'groups.json')
    const owner = { sessionName: 'project', chatId: 'chat' }
    const file = tokenStatsPanelPath(dir)
    const reader = () => new GroupTpmIndex(groups, async input => example(input.asOf)).panelReader()
    await reader()([owner])
    const previous = JSON.parse(readFileSync(file, 'utf8'))
    for (const prefix of [[], ['output']]) {
      const source = digest(JSON.stringify([...prefix, undefined, undefined, process.env.CODEX_HOME,
        process.env.CLAUDE_CONFIG_DIR, process.env.DSH_HOME, process.env.HOME, process.env.USERPROFILE]))
      writeFileSync(file, JSON.stringify({ ...previous, source }))
      const panel = reader()
      expect(panel.cached!([owner])).toBeNull()
      await panel([owner])
    }
    const cached = new GroupTpmIndex(groups).panelReader().cached!([owner])
    expect(cached?.device.total[0]).toBe(20)
    expect(cached?.sessions.get(owner)?.rate).toBe(20)
    expect(readdirSync(dir)).toHaveLength(1) // A valid legacy snapshot needs no unreadable backup.
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('an upgrade warms only an absent snapshot, and a request during warmup shares the worker', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'panel-warm-'))
  try {
    const groups = join(dir, 'groups.json'), events = join(dir, 'events')
    let scans = 0, finish!: () => void
    const gate = new Promise<void>(ok => { finish = ok })
    const read = new GroupTpmIndex(groups, async input => {
      scans++
      await gate
      return example(input.asOf)
    }).panelReader()
    await warmPanelTpm(read, [], events)
    expect(scans).toBe(0)
    mkdirSync(events)
    const warm = warmPanelTpm(read, [], events)
    const first = read([])
    expect(scans).toBe(1)
    finish()
    await warm
    expect((await first)?.device.total[0]).toBe(20)
    await warmPanelTpm(read, [], events)
    expect(scans).toBe(1)
  } finally { rmSync(dir, { force: true, recursive: true }) }
})

test('a panel snapshot survives reload, joins only the same bindings and never uses another history source', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'panel-cache-'))
  try {
    const file = join(dir, 'groups.json'), saved = tokenStatsPanelPath(dir)
    const owner = { sessionName: 'PRIVATE-project', chatId: 'PRIVATE-chat' }
    const idx = new GroupTpmIndex(file, async input => example(input.asOf))
    idx.group(owner.sessionName, owner.chatId).remember('claude', 'PRIVATE-session', 0)
    const read = idx.panelReader('PRIVATE-codex', () => ['PRIVATE-claude'])
    expect(read.cached!([owner])).toBeNull()
    await read([owner])
    const copy = { ...owner }
    const cached = new GroupTpmIndex(file).panelReader('PRIVATE-codex', () => ['PRIVATE-claude']).cached!([copy])
    expect(cached?.device.total[0]).toBe(20)
    expect(cached?.sessions.get(copy)).toEqual({ rate: 20, partial: false })
    expect(cached?.sessions.get(owner)).toBeUndefined()
    expect(new GroupTpmIndex(file).panelReader('different', () => ['PRIVATE-claude']).cached!([copy])).toBeNull()
    // Binding another child changes the parent's denominator, so even the existing row cannot be reused.
    idx.group(owner.sessionName, owner.chatId).remember('dsh', 'PRIVATE-child', 0)
    expect(read.cached!([owner])?.sessions.size).toBe(0)
    expect(read.cached!([owner])?.device.total[0]).toBe(20)
    expect(readFileSync(saved, 'utf8')).not.toMatch(/PRIVATE|\.jsonl|frameDigest|keyDigest/)
    if (process.platform !== 'win32') expect(statSync(saved).mode & 0o777).toBe(0o600)
  } finally { rmSync(dir, { force: true, recursive: true }) }
})

test('broken snapshots are kept, old scans cannot overwrite newer ones and expired or future data stays off cards', () => {
  const dir = mkdtempSync(join(tmpdir(), 'panel-expire-'))
  try {
    const file = tokenStatsPanelPath(dir), now = Date.now()
    const source = digest('source'), scope = digest('scope')
    writeFileSync(file, 'broken')
    const cache = new PanelTpmCache(file)
    expect(cache.read(source, scope, now)).toBeNull()
    cache.save(source, scope, example(now))
    cache.save(source, scope, example(now - 10))
    expect(cache.read(source, scope, now)?.asOf).toBe(now)
    expect(cache.read(source, scope, now - 1)).toBeNull()
    expect(cache.read(source, scope, now + 86_400_001)).toBeNull()
    expect(cache.read(source, digest('changed'), now)?.sessions).toBeUndefined()
    const backup = readdirSync(dir).find(name => name.includes('.unreadable-'))
    expect(readFileSync(join(dir, backup!), 'utf8')).toBe('broken')
  } finally { rmSync(dir, { force: true, recursive: true }) }
})
