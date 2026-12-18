import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertNoPrivateNames, buildFeed, since } from '../src/feed.js'
import { createEventStore } from '../src/events.js'
import { NOW, agentEvent, ago, repoResult, usageReport } from './helpers.js'

// The event state after these events, as the collector hands it to the feed.
function agentsAfter(list, now = NOW) {
  const store = createEventStore()
  for (const e of list) store.apply(agentEvent(e))
  return store.view(now)
}

function input(over = {}) {
  const privRepo = repoResult({
    fullName: 'vanoorschot-dev/link-pilot',
    private: true,
    mergedPrs7d: 2,
    closedIssues7d: 1,
    activity: [{ at: ago(5), role: 'assistant', who: 'assistant', text: 'pushed 2 commits to link-pilot/fix', publicText: 'pushed 2 commits · private repo', private: true }],
    openTasks: [
      { kind: 'pr', number: 9, title: 'A rather long secret title for the task', url: 'u9', by: 'vanoorschot-assistant', updatedAt: ago(4), waiting: true, draft: false },
      { kind: 'issue', number: 5, title: 'Question', url: 'u5', by: 'vanoorschot-assistant', updatedAt: ago(9), waiting: true, draft: false }
    ],
    builder: { running: false, lastRunAt: ago(90) }
  })
  const pubRepo = repoResult({
    fullName: 'SebastiaanvanOorschot/HobbyHub',
    private: false,
    mergedPrs7d: 1,
    paLastAt: ago(20),
    activity: [{ at: ago(20), role: 'pa', who: 'PA', text: 'opened HobbyHub#2 — Agent desk', publicText: 'opened HobbyHub#2 — Agent desk', private: false }],
    openTasks: [{ kind: 'pr', number: 3, title: 'Draft', url: 'u3', by: 'SebastiaanvanOorschot', updatedAt: ago(30), waiting: false, draft: true }]
  })
  return {
    snapshot: {
      repos: [pubRepo, privRepo],
      thread: {
        repo: privRepo.repo,
        number: 8,
        title: 'Firewall logging check',
        url: 'u8',
        messages: [{ at: ago(70), role: 'pa', text: 'Opened: Firewall logging check', generic: 'Opens a pull request.' }]
      }
    },
    usage: usageReport(),
    agents: agentsAfter([{ at: ago(3), repo: 'vanoorschot-dev/link-pilot' }]),
    health: [
      { name: 'web vm', status: 'up', lastPing: ago(3), uptime: 99.5 },
      { name: 'pve heartbeat', status: 'down', lastPing: ago(90), uptime: 97 }
    ],
    now: NOW,
    ...over
  }
}

test('owner feed has the details', () => {
  const f = buildFeed('owner', input())
  assert.equal(f.viewer, 'owner')
  assert.equal(f.status.state, 'working')
  assert.equal(f.status.text, 'working on link-pilot#9')
  assert.equal(f.stats.tasksDone7d, 4)
  assert.equal(f.stats.prsMerged7d, 3)
  assert.equal(f.stats.waiting, 2)
  assert.equal(f.stats.uptime30d, 97)
  assert.equal(f.waiting.length, 2)
  assert.equal(f.waiting[0].action, 'Review PR')
  assert.equal(f.waiting[1].action, 'Answer')
  assert.equal(f.activity[0].text, 'pushed 2 commits to link-pilot/fix')
  assert.equal(f.map.groups[1].repos[0].name, 'link-pilot')
  assert.equal(f.map.groups[1].repos[0].tasks[0].text.length <= 24, true)
  assert.equal(f.map.groups[1].repos[0].tasks[0].state, 'working')
  assert.equal(f.thread.url, 'u8')
  assert.deepEqual(f.usage.split.map((s) => s.name), ['link-pilot', 'HobbyHub'])
  assert.equal(f.health[1].ok, false)
  assert.match(f.health[0].text, /up · last ping 3 min ago/)
})

test('public feed hides private names, task text and server details', () => {
  const inp = input()
  const f = buildFeed('public', inp)
  assert.equal(f.viewer, 'public')
  assert.equal(f.status.text, 'working on 1 task')
  assert.deepEqual(f.waiting, [])
  assert.equal(f.activity[0].text, 'pushed 2 commits · private repo')
  assert.equal(f.map.groups[1].repos[0].name, 'private repo')
  assert.equal(f.map.groups[1].repos[0].tasks[0].text, 'private task')
  assert.equal(f.map.groups[0].repos[0].name, 'HobbyHub')
  assert.equal(f.map.groups[0].repos[0].tasks[0].status, 'draft')
  assert.equal(f.thread.title, 'task in a private repo · content hidden')
  assert.equal(f.thread.url, null)
  assert.equal(f.thread.messages[0].text, 'Opens a pull request.')
  assert.deepEqual(f.usage.split.map((s) => s.name), ['private repos', 'HobbyHub'])
  assert.deepEqual(f.health.map((h) => h.name), ['web', 'host'])
  assert.equal(f.health[1].text, 'needs attention')
  assert.doesNotThrow(() => assertNoPrivateNames(f, inp.snapshot))
  assert.doesNotMatch(JSON.stringify(f), /secret title|Firewall|link-pilot/i)
})

test('public check names are unique', () => {
  const health = ['pve heartbeat', 'web vm', 'agent vm', 'pve alerts', 'builder vm', 'something else', 'another'].map((name) => ({ name, status: 'up', lastPing: ago(1), uptime: 100 }))
  const f = buildFeed('public', input({ health }))
  assert.deepEqual(f.health.map((h) => h.name), ['host', 'web', 'agents', 'alerts', 'builder', 'server', 'server 2'])
})

test('the leak check stops a public feed that names a private repo', () => {
  const inp = input()
  const f = buildFeed('owner', inp)
  assert.throws(() => assertNoPrivateNames(f, inp.snapshot), /private repo/)
})

test('a quiet desk without any data still makes a valid feed', () => {
  const f = buildFeed('public', { snapshot: null, usage: null, health: null, now: NOW })
  assert.equal(f.status.state, 'idle')
  assert.equal(f.stats.uptime30d, null)
  assert.equal(f.thread.messages.length, 0)
  assert.equal(f.latest.text, 'no activity yet')
  assert.deepEqual(f.usage.days, [])
  assert.deepEqual(f.recent, [])
  assert.equal(f.map.agents.find((a) => a.id === 'worker').state, 'idle')
})

test('roles come from the agent events, not from the usage report', () => {
  const agent = (f, id) => f.map.agents.find((a) => a.id === id)
  // The exporter says active, but no event says so: idle, for as long as the exporter saw.
  const quiet = buildFeed('owner', input({ agents: undefined, usage: usageReport({ assistant: { active: true, lastActivityAt: ago(30) } }) }))
  assert.equal(quiet.status.state, 'idle')
  assert.equal(agent(quiet, 'assistant').status, 'idle 30 min')

  const busy = buildFeed('owner', input({
    agents: agentsAfter([
      { at: ago(10) },
      { kind: 'subagent_start', agentType: 'worker', at: ago(8) },
      { kind: 'subagent_stop', agentType: 'worker', at: ago(4) },
      { kind: 'subagent_start', agentType: 'reviewer', at: ago(3) }
    ])
  }))
  assert.equal(agent(busy, 'assistant').state, 'working')
  assert.equal(agent(busy, 'assistant').since, ago(10))
  assert.equal(agent(busy, 'reviewer').status, 'reviewing')
  assert.equal(agent(busy, 'worker').state, 'idle')
  assert.equal(agent(busy, 'worker').status, 'idle 4 min')
  assert.equal(agent(busy, 'worker').since, ago(4))
  assert.equal(busy.map.pillar.working, 2)
  assert.deepEqual(busy.map.links, [{ from: 'reviewer', to: 'assistant', kind: 'review' }])
})

test('a role working with no event for 20 minutes shows as stale', () => {
  const f = buildFeed('owner', input({ agents: agentsAfter([{ kind: 'subagent_start', agentType: 'worker', at: ago(21) }]) }))
  const worker = f.map.agents.find((a) => a.id === 'worker')
  assert.equal(worker.state, 'stale')
  assert.equal(worker.status, 'stale?')
  assert.equal(worker.since, ago(1))
  assert.equal(f.status.state, 'idle')
})

test('recent agent events hide private repos in the public feed', () => {
  const inp = input({
    agents: agentsAfter([
      { at: ago(5), repo: 'vanoorschot-dev/link-pilot' },
      { kind: 'subagent_start', agentType: 'worker', at: ago(4), repo: 'SebastiaanvanOorschot/HobbyHub' },
      { kind: 'subagent_start', agentType: 'reviewer', at: ago(3), repo: 'link-pilot' },
      { kind: 'doorbell_rang', session: null, at: ago(2) }
    ])
  })
  const pub = buildFeed('public', inp)
  assert.deepEqual(pub.recent, [
    { at: ago(2), who: 'doorbell', text: 'rang: work on GitHub' },
    { at: ago(3), who: 'reviewer', text: 'started reviewing in a private repo' },
    { at: ago(4), who: 'worker', text: 'started working in HobbyHub' },
    { at: ago(5), who: 'assistant', text: 'started a session in a private repo' }
  ])
  assert.doesNotThrow(() => assertNoPrivateNames(pub, inp.snapshot))
  assert.doesNotMatch(JSON.stringify(pub.recent), /link-pilot/)

  const own = buildFeed('owner', inp)
  assert.equal(own.recent[1].text, 'started reviewing in link-pilot')
  assert.equal(own.recent[3].text, 'started a session in link-pilot')
})

test('plan limits, until a window resets', () => {
  const limits = { fiveHour: { usedPct: 23.5, resetsAt: ago(-60) }, sevenDay: { usedPct: 61, resetsAt: ago(1) } }
  const f = buildFeed('public', input({ agents: agentsAfter([{ kind: 'limits', session: null, at: ago(2), data: limits }]) }))
  assert.deepEqual(f.usage.limits, { fiveHour: limits.fiveHour, sevenDay: null, asOf: ago(2) })
  assert.deepEqual(buildFeed('public', input({ agents: undefined })).usage.limits, { fiveHour: null, sevenDay: null, asOf: null })
})

test('a usage repo we do not know counts as private', () => {
  const f = buildFeed('public', input({ usage: usageReport({ repos: [{ repo: 'mystery', tokens: 5 }] }) }))
  assert.deepEqual(f.usage.split, [{ name: 'private repos', pct: 100 }])
})

test('time since', () => {
  assert.equal(since(null, NOW), '')
  assert.equal(since(ago(0.2), NOW), 'just now')
  assert.equal(since(ago(8), NOW), '8 min')
  assert.equal(since(ago(180), NOW), '3 h')
  assert.equal(since(ago(60 * 24 * 3), NOW), '3 days')
})
