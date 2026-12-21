import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCollector } from '../src/collector.js'
import { createEventStore } from '../src/events.js'
import { NOW, ago, testConfig } from './helpers.js'

const silent = { warn() {}, error() {}, log() {} }
const usage = { get: () => null }

// A tiny fake GitHub for two repos; `fail` makes one repo's calls fail.
function fakeGh(state) {
  const gh = {
    getNewest: (path) => gh.get(path),
    get: async (path) => {
      state.calls?.push(path)
      if (state.fail && path.includes(state.fail)) throw new Error('boom')
      const isPriv = path.includes('vanoorschot-dev')
      if (/^\/repos\/[^/]+\/[^/]+$/.test(path)) return { private: isPriv }
      if (path.includes('/events')) return []
      if (path.includes('/pulls?')) return isPriv ? [{ number: 8, state: 'closed', merged_at: ago(30), created_at: ago(90), title: 'Merged thing', html_url: 'u', user: { login: 'vanoorschot-assistant' }, head: { sha: 's' } }] : []
      if (path.includes('/reviews')) return []
      if (path.includes('/comments')) return []
      if (path.includes('/issues?')) return []
      if (path.includes('/commits')) return []
      if (path.includes('/actions/runs')) return { workflow_runs: [] }
      throw new Error(`unexpected ${path}`)
    }
  }
  return gh
}

test('collects, builds both feeds and the story of the last merge', async () => {
  const gh = fakeGh({})
  const c = createCollector({ config: testConfig(), gh, usage, events: createEventStore(), fetchImpl: async () => ({ ok: false }), log: silent })
  await c.run(NOW)
  assert.equal(c.state.feeds.owner.stats.prsMerged7d, 1)
  assert.equal(c.state.feeds.owner.thread.title, 'link-pilot#8 · Merged thing')
  assert.equal(c.state.feeds.public.thread.title, 'task in a private repo · content hidden')
  assert.equal(c.state.lastError, null)
})

test('a repo that fails keeps its last good data', async () => {
  const s = {}
  const c = createCollector({ config: testConfig(), gh: fakeGh(s), usage, events: createEventStore(), log: silent })
  await c.run(NOW)
  s.fail = 'link-pilot'
  await c.run(NOW)
  assert.equal(c.state.feeds.owner.stats.prsMerged7d, 1)
})

test('keeps the previous public feed when the new one would leak', async () => {
  const c = createCollector({ config: testConfig(), gh: fakeGh({}), usage, events: createEventStore(), log: silent })
  await c.run(NOW)
  const safe = c.state.feeds.public
  // Pretend a private repo name ended up in a public line.
  c.state.snapshot.repos[1].activity.push({ at: ago(1), role: 'assistant', who: 'assistant', text: 'x', publicText: 'pushed to link-pilot', private: true })
  c.rebuild(NOW)
  assert.equal(c.state.feeds.public, safe)
  assert.match(c.state.lastError, /private repo/)
})

test('a webhook refresh reads only that repo and hands the feeds on', async () => {
  const s = {}
  const pushed = []
  const c = createCollector({ config: testConfig(), gh: fakeGh(s), usage, events: createEventStore(), onFeeds: (f) => pushed.push(f), log: silent })
  await c.run(NOW)
  s.calls = []
  assert.equal(await c.refreshRepo('sebastiaanvanoorschot/hobbyhub', NOW), true)
  assert.ok(s.calls.length > 0)
  assert.ok(s.calls.every((p) => p.includes('/SebastiaanvanOorschot/HobbyHub')))
  assert.equal(pushed.length, 2)
  assert.equal(pushed[1], c.state.feeds)
})

test('a webhook refresh for a repo we do not watch reads nothing', async () => {
  const s = {}
  const c = createCollector({ config: testConfig(), gh: fakeGh(s), usage, events: createEventStore(), log: silent })
  await c.run(NOW)
  s.calls = []
  assert.equal(await c.refreshRepo('someone/else', NOW), false)
  assert.deepEqual(s.calls, [])
})
