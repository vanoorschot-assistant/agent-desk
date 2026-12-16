import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUsageStore, parseUsageReport } from '../src/usage.js'

const good = () => ({
  version: 1,
  sentAt: '2026-12-16T12:00:00Z',
  days: [{ date: '2026-12-16', tokens: 10, sessions: 1 }],
  repos: [{ repo: 'vanoorschot-dev/link-pilot', tokens: 10 }],
  sessions24h: 1,
  assistant: { active: true, lastActivityAt: '2026-12-16T11:59:00Z' },
  reviewer: { active: false, lastActivityAt: null },
  extra: 'dropped'
})

test('keeps only the known fields of a good report', () => {
  const r = parseUsageReport(JSON.stringify(good()))
  assert.equal(r.extra, undefined)
  assert.equal(r.repos[0].repo, 'vanoorschot-dev/link-pilot')
  assert.ok(r.receivedAt)
})

test('refuses bad reports', () => {
  const bad = [
    'not json',
    JSON.stringify({ ...good(), version: 2 }),
    JSON.stringify({ ...good(), sentAt: 'yesterday' }),
    JSON.stringify({ ...good(), days: [{ date: '16-12-2026', tokens: 1, sessions: 1 }] }),
    JSON.stringify({ ...good(), days: [{ date: '2026-12-16', tokens: -1, sessions: 1 }] }),
    JSON.stringify({ ...good(), days: Array(40).fill({ date: '2026-12-16', tokens: 1, sessions: 1 }) }),
    JSON.stringify({ ...good(), repos: [{ repo: '../etc/passwd', tokens: 1 }] }),
    JSON.stringify({ ...good(), repos: 'x' }),
    JSON.stringify({ ...good(), sessions24h: 1.5 }),
    JSON.stringify({ ...good(), assistant: { active: 'yes', lastActivityAt: null } }),
    'x'.repeat(20_000)
  ]
  for (const body of bad) assert.throws(() => parseUsageReport(body))
  assert.throws(() => parseUsageReport(undefined))
})

test('saves to disk and reads it back after a restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'usage-'))
  const a = createUsageStore(join(dir, 'data'))
  await a.load()
  assert.equal(a.get(), null)
  const r = parseUsageReport(JSON.stringify(good()))
  await a.save(r)
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'data', 'usage.json'), 'utf8')), r)
  const b = createUsageStore(join(dir, 'data'))
  await b.load()
  assert.deepEqual(b.get(), r)
})
