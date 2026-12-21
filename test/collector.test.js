import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCollector } from '../src/collector.js'
import { createEventStore } from '../src/events.js'
import { assertNoPrivateNames } from '../src/feed.js'
import { NOW, ago, repoResult, testConfig, usageReport } from './helpers.js'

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
  c.state.snapshot.repos[1].activity.push({ at: ago(1), role: 'assistant', who: 'assistant', text: 'x', publicText: 'pushed to link-pilot', publicPlain: 'pushed to link-pilot', private: true })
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

// A log that keeps its lines.
function logLines() {
  const lines = []
  return { lines, warn: (m) => lines.push(m), error: (m) => lines.push(m), log() {} }
}

test('a leak on the first round: the owner feed and the starting public feed', () => {
  const log = logLines()
  const pushed = []
  const c = createCollector({ config: testConfig(), gh: fakeGh({}), usage, events: createEventStore(), onFeeds: (f) => pushed.push(f), log })
  const leaky = { at: ago(1), role: 'assistant', who: 'assistant', text: 'pushed to link-pilot/x', publicText: 'pushed to link-pilot', publicPlain: 'pushed to link-pilot', private: true }
  c.state.snapshot = { repos: [repoResult({ fullName: 'vanoorschot-dev/link-pilot', private: true, activity: [leaky] })], thread: null }
  c.rebuild(NOW)
  assert.equal(c.state.feeds.owner.viewer, 'owner')
  assert.equal(c.state.feeds.owner.activity[0].text, 'pushed to link-pilot/x')
  const pub = c.state.feeds.public
  assert.equal(pub.viewer, 'public')
  assert.equal(pub.status.text, 'the desk is starting')
  assert.equal(pub.latest.text, 'the desk is starting')
  assert.deepEqual(pub.activity, [])
  assert.deepEqual(pub.map.groups.map((g) => g.repos), [[], []])
  assert.doesNotThrow(() => assertNoPrivateNames(pub, c.state.snapshot))
  assert.deepEqual(log.lines, ['agent-desk: public feed would show a private repo; serving the starting public feed'])
  assert.equal(pushed.at(-1), c.state.feeds)

  // The next clean round replaces the starting feed.
  c.state.snapshot = { repos: [repoResult({ fullName: 'vanoorschot-dev/link-pilot', private: true })], thread: null }
  c.rebuild(NOW)
  assert.equal(c.state.feeds.public.status.text, 'idle')
  assert.equal(c.state.lastError, null)
})

// A fake GitHub like the live one: three private repos with items waiting on
// Sebastiaan, his answer queued, the bot's hand-off and team pull requests,
// and a public repo whose newest merged pull request names a private repo.
const BOT = 'vanoorschot-assistant'
const ME = 'SebastiaanvanOorschot'
const LIVE_REPOS = ['vanoorschot-dev/assistant', 'vanoorschot-dev/webserver', 'vanoorschot-dev/link-pilot', 'vanoorschot-dev/agent-desk']
function liveGh(state = {}) {
  const handOff = (repo, branch) => `READY TO MERGE: ${'a'.repeat(40)} · reviewer APPROVE · security NO BLOCKERS\nhttps://github.com/vanoorschot-dev/${repo}/compare/master...${BOT}:${repo}:${branch}?quick_pull=1`
  const issue = (repo, number, title) => ({ number, state: 'open', title, html_url: `https://github.com/vanoorschot-dev/${repo}/issues/${number}`, created_at: ago(600), user: { login: ME } })
  const pull = (repo, number, title, over) => ({
    number, title, html_url: `https://github.com/vanoorschot-dev/${repo}/pull/${number}`, created_at: ago(200), updated_at: ago(20), user: { login: BOT },
    head: { label: `${BOT}:b${number}`, sha: `h${number}`, repo: { owner: { login: BOT } } }, body: '', ...over
  })
  const data = {
    assistant: {
      issues: [issue('assistant', 51, 'Desk: true words')],
      labelled: [51, 70],
      comments: { 51: [{ user: { login: BOT }, created_at: ago(300), html_url: 'c51', body: handOff('assistant', 'desk') }, { user: { login: ME }, created_at: ago(10), body: 'ok' }] },
      pulls: [pull('assistant', 70, 'agent-factory: review gate', { state: 'open', body: 'Closes #65' })],
      events: [{ type: 'PushEvent', payload: { size: 2, ref: 'refs/heads/b70', head: 'h70' }, actor: { login: BOT }, created_at: ago(15) }]
    },
    webserver: {
      issues: [issue('webserver', 12, 'Tunnel route')],
      labelled: [12],
      comments: { 12: [{ user: { login: BOT }, created_at: ago(500), html_url: 'cw', body: handOff('webserver', 'route') }] },
      pulls: [],
      events: []
    },
    'link-pilot': { issues: [issue('link-pilot', 5, 'Question')], labelled: [5], comments: {}, pulls: [], events: [] },
    'agent-desk': {
      issues: [],
      labelled: [],
      comments: { 8: [{ user: { login: BOT }, created_at: ago(70), body: state.cleanStory ? 'Reviewer: APPROVE' : 'Reviewer: APPROVE, closes vanoorschot-dev/assistant#51' }] },
      pulls: [
        pull('agent-desk', 8, state.cleanStory ? 'Desk: only show what is true' : 'Desk: only show what is true (assistant#51)', { state: 'closed', merged_at: ago(60), merged_by: { login: ME }, body: 'Closes vanoorschot-dev/assistant#51' }),
        pull('agent-desk', 7, 'Desk: plain words', { state: 'closed', merged_at: ago(300), merged_by: { login: ME } }),
        pull('agent-desk', 10, 'Desk: current titles', { state: 'open', body: 'Part of vanoorschot-dev/webserver#12' })
      ],
      events: [
        { type: 'PullRequestEvent', payload: { action: 'opened', number: 8 }, actor: { login: BOT }, created_at: ago(120) },
        { type: 'PullRequestEvent', payload: { action: 'merged', number: 8 }, actor: { login: ME }, created_at: ago(60) },
        { type: 'PushEvent', payload: { size: 1, ref: 'refs/heads/webserver-route', head: 'h10' }, actor: { login: BOT }, created_at: ago(30) }
      ]
    },
    // A second public repo, whose pull request names the first.
    HobbyHub: {
      issues: [],
      labelled: [],
      comments: {},
      pulls: [pull('HobbyHub', 3, 'Link the agent-desk page', { state: 'open' })],
      events: [{ type: 'PullRequestEvent', payload: { action: 'opened', number: 3 }, actor: { login: BOT }, created_at: ago(1) }]
    }
  }
  const gh = {
    getNewest: (path) => gh.get(path),
    get: async (path) => {
      state.calls?.push(path)
      if (state.fail && path.includes(state.fail)) throw new Error('boom')
      const [, owner, name, rest] = path.match(/^\/repos\/([^/]+)\/([^/?]+)(.*)$/)
      const d = data[name]
      const all = [...d.issues, ...d.pulls.map((p) => ({ ...p, pull_request: {} }))]
      if (rest === '') return { private: owner === 'vanoorschot-dev' && name !== 'agent-desk' }
      if (rest.startsWith('/events')) return d.events
      if (rest.startsWith('/pulls?')) return d.pulls
      if (rest.startsWith('/issues?state=open&labels')) return d.labelled.map((n) => all.find((i) => i.number === n))
      if (rest.startsWith('/issues?')) return all
      if (/^\/issues\/\d+\/events/.test(rest)) return [{ event: 'labeled', label: { name: 'needs-sebastiaan' }, created_at: ago(400) }]
      const comments = rest.match(/^\/issues\/(\d+)\/comments/)
      if (comments) return d.comments[comments[1]] ?? []
      if (/^\/pulls\/\d+\/(reviews|commits)/.test(rest)) return []
      if (rest.startsWith('/commits')) return []
      if (rest.startsWith('/actions/runs')) return { workflow_runs: [] }
      throw new Error(`unexpected ${path}`)
    }
  }
  return gh
}

function liveCollector(gh, log, repos = LIVE_REPOS) {
  const events = createEventStore()
  events.apply({ kind: 'subagent_start', session: 's1', agentType: 'worker', repo: 'vanoorschot-dev/webserver', at: ago(3), data: {} })
  events.apply({ kind: 'subagent_stop', session: 's1', agentType: 'worker', repo: 'vanoorschot-dev/webserver', at: ago(2), data: {} })
  const config = testConfig({ repos, timeZone: 'Europe/Amsterdam' })
  return createCollector({ config, gh, usage: { get: () => usageReport() }, events, log })
}

test('from empty, a desk like the live one gives a public feed without private names', async () => {
  const log = logLines()
  const c = liveCollector(liveGh(), log)
  await c.run(NOW)
  const { owner, public: pub } = c.state.feeds
  assert.doesNotThrow(() => assertNoPrivateNames(pub, c.state.snapshot))
  assert.equal(c.state.lastError, null)
  assert.notEqual(pub.status.text, 'the desk is starting')
  // The owner sees what waits and his queued answer; the public only counts.
  // (The hand-off comments only give compare links, which stay owner-only.)
  assert.equal(owner.waiting.length, 3)
  assert.match(owner.map.agents.find((a) => a.id === 'assistant').status, /^queued: your comment on assistant#51/)
  assert.equal(pub.stats.waiting, 3)
  assert.equal(pub.map.agents.find((a) => a.id === 'assistant').status, 'queued: an answer from Sebastiaan, starts at the next doorbell run')
  assert.deepEqual(pub.recent.map((e) => e.text), ['finished in a private repo', 'started working in a private repo'])
  assert.deepEqual(pub.map.flow, owner.map.flow)
  assert.equal(pub.usage.tokensScope, 'sessions on the agent VM only')
  // Public lines whose title or branch names a private repo lose them.
  assert.deepEqual(pub.activity.filter((a) => a.text.includes('agent-desk')).map((a) => a.text), [
    'pushed 1 commit to agent-desk',
    'merged agent-desk#8',
    'opened agent-desk#8'
  ])
  assert.equal(owner.activity.find((a) => a.text.startsWith('merged')).text, 'merged agent-desk#8 — Desk: only show what is true (assistant#51)')
})

test('a story that names a private repo is skipped for the next one, logged once', async () => {
  const log = logLines()
  const c = liveCollector(liveGh(), log)
  await c.run(NOW)
  await c.run(NOW)
  assert.equal(c.state.feeds.public.thread.title, 'agent-desk#7 · Desk: plain words')
  assert.equal(c.state.feeds.owner.thread.title, 'agent-desk#7 · Desk: plain words')
  assert.deepEqual(log.lines, ['agent-desk: story vanoorschot-dev/agent-desk#8@' + ago(60) + ' names a private repo; taking the next one'])

  // A story that names no private repo is told as before.
  const clean = liveCollector(liveGh({ cleanStory: true }), logLines())
  await clean.run(NOW)
  assert.equal(clean.state.feeds.public.thread.title, 'agent-desk#8 · Desk: only show what is true')
})

test('a private repo that has not loaded yet counts as private', async () => {
  const log = logLines()
  const state = { fail: 'vanoorschot-dev/assistant' }
  const c = liveCollector(liveGh(state), log)
  await c.run(NOW)
  const first = JSON.stringify(c.state.feeds.public).toLowerCase()
  assert.ok(!first.includes('assistant#') && !first.includes('vanoorschot-dev/assistant'))
  assert.equal(c.state.feeds.public.thread.title, 'agent-desk#7 · Desk: plain words')
  assert.equal(c.state.lastError, null)
  state.fail = null
  await c.run(NOW)
  await c.run(NOW)
  assert.doesNotThrow(() => assertNoPrivateNames(c.state.feeds.public, c.state.snapshot))
  assert.equal(c.state.lastError, null)
  assert.equal(c.state.feeds.public.thread.title, 'agent-desk#7 · Desk: plain words')
  assert.equal(log.lines.filter((l) => l.includes('names a private repo')).length, 1)
})

test('a public repo that fails to load does not stop the public feed', async () => {
  const log = logLines()
  const state = { fail: 'vanoorschot-dev/agent-desk' }
  const c = liveCollector(liveGh(state), log, [...LIVE_REPOS, 'SebastiaanvanOorschot/HobbyHub'])
  for (let round = 0; round < 2; round++) {
    await c.run(NOW)
    assert.equal(c.state.lastError, null)
    assert.notEqual(c.state.feeds.public.status.text, 'the desk is starting')
    // Its name is unknown as public yet: hidden in the other repo's lines.
    assert.equal(c.state.feeds.public.activity[0].text, 'opened HobbyHub#3')
    assert.equal(c.state.feeds.owner.activity[0].text, 'opened HobbyHub#3 — Link the agent-desk page')
  }
  // Once it loads, its name is public again.
  state.fail = null
  await c.run(NOW)
  assert.equal(c.state.feeds.public.activity[0].text, 'opened HobbyHub#3 — Link the agent-desk page')
  assert.equal(c.state.feeds.public.thread.title, 'agent-desk#7 · Desk: plain words')
})
