import { test } from 'node:test'
import assert from 'node:assert/strict'
import { STALE_MS, createEventStore, parseAgentEvent } from '../src/events.js'
import { NOW, agentEvent, ago } from './helpers.js'

const body = (over = {}) => JSON.stringify({ kind: 'session_start', session: 'abc-123', agentType: null, repo: 'vanoorschot-dev/agent-desk', at: ago(1), data: {}, ...over })

function storeWith(list) {
  const store = createEventStore()
  for (const e of list) store.apply(agentEvent(e))
  return store
}

test('keeps only names and states of a good event', () => {
  const e = parseAgentEvent(body({ data: { prompt: 'secret plans', tool_input: 'rm -rf' }, extra: 'dropped' }), NOW)
  assert.deepEqual(e, { kind: 'session_start', session: 'abc-123', agentType: null, repo: 'vanoorschot-dev/agent-desk', at: ago(1), data: {} })
})

test('doorbell events need no session; agent events do', () => {
  assert.equal(parseAgentEvent(body({ kind: 'doorbell_rang', session: null }), NOW).session, null)
  assert.throws(() => parseAgentEvent(body({ session: null }), NOW), /missing session/)
})

test('refuses bad events', () => {
  const bad = [
    'not json',
    body({ kind: 'prompt' }),
    body({ session: 'has spaces' }),
    body({ agentType: 'Explore' }),
    body({ repo: '../etc/passwd' }),
    body({ at: 'yesterday' }),
    body({ kind: 'limits', data: null }),
    body({ kind: 'limits', data: { fiveHour: { usedPct: 120, resetsAt: ago(-60) } } }),
    body({ kind: 'limits', data: { fiveHour: { usedPct: 5, resetsAt: 'soon' } } }),
    JSON.stringify({ kind: 'stop', session: 'a', at: ago(1), pad: 'x'.repeat(5000) })
  ]
  for (const b of bad) assert.throws(() => parseAgentEvent(b, NOW))
})

test('limits keep the two windows; a missing window is null', () => {
  const e = parseAgentEvent(body({ kind: 'limits', session: null, data: { fiveHour: { usedPct: 23.5, resetsAt: '2026-12-16T14:00:00Z' } } }), NOW)
  assert.deepEqual(e.data, { fiveHour: { usedPct: 23.5, resetsAt: '2026-12-16T14:00:00.000Z' }, sevenDay: null })
})

test('a time in the future counts as now', () => {
  assert.equal(parseAgentEvent(body({ at: ago(-30) }), NOW).at, new Date(NOW).toISOString())
})

test('a session works from its start until it stops', () => {
  const store = storeWith([{ at: ago(10) }])
  assert.deepEqual(store.view(NOW).roles.assistant, { state: 'working', since: ago(10) })
  store.apply(agentEvent({ kind: 'stop', at: ago(2) }))
  assert.deepEqual(store.view(NOW).roles.assistant, { state: 'idle', since: ago(2) })
})

test('worker and reviewer work from subagent start until subagent stop', () => {
  const store = storeWith([
    { at: ago(10) },
    { kind: 'subagent_start', agentType: 'worker', at: ago(9) },
    { kind: 'subagent_stop', agentType: 'worker', at: ago(5) },
    { kind: 'subagent_start', agentType: 'reviewer', at: ago(4) }
  ])
  const { roles } = store.view(NOW)
  assert.deepEqual(roles.worker, { state: 'idle', since: ago(5) })
  assert.deepEqual(roles.reviewer, { state: 'working', since: ago(4) })
  assert.equal(roles.assistant.since, ago(10))
})

test('a stop or the end of a session also ends its subagents', () => {
  const stopped = storeWith([{ kind: 'subagent_start', agentType: 'worker', at: ago(9) }, { kind: 'stop', at: ago(3) }])
  assert.equal(stopped.view(NOW).roles.worker.state, 'idle')
  const ended = storeWith([{ kind: 'subagent_start', agentType: 'worker', at: ago(9) }, { kind: 'session_end', at: ago(3) }])
  assert.equal(ended.view(NOW).roles.worker.state, 'idle')
  assert.equal(ended.view(NOW).roles.assistant.state, 'idle')
})

test('two sessions: a role stays working until both are done', () => {
  const store = storeWith([{ session: 'a', at: ago(10) }, { session: 'b', at: ago(8) }, { session: 'a', kind: 'stop', at: ago(5) }])
  assert.equal(store.view(NOW).roles.assistant.state, 'working')
  assert.equal(store.view(NOW).roles.assistant.since, ago(10))
})

test('working with no event for 20 minutes is stale, and an event makes it working again', () => {
  const store = storeWith([{ kind: 'subagent_start', agentType: 'worker', at: ago(30) }])
  assert.deepEqual(store.view(NOW - 11 * 60_000).roles.worker, { state: 'working', since: ago(30) })
  assert.deepEqual(store.view(NOW).roles.worker, { state: 'stale', since: ago(10) })
  store.apply(agentEvent({ kind: 'subagent_start', agentType: 'reviewer', at: ago(1) }))
  assert.deepEqual(store.view(NOW).roles.worker, { state: 'working', since: ago(1) })
})

test('next stale time is 20 minutes after the last event of a working role', () => {
  assert.equal(createEventStore().nextStaleAt(NOW), null)
  const store = storeWith([{ at: ago(5) }])
  assert.equal(store.nextStaleAt(NOW), Date.parse(ago(5)) + STALE_MS)
  store.apply(agentEvent({ kind: 'stop', at: ago(1) }))
  assert.equal(store.nextStaleAt(NOW), null)
})

test('a session that never ended is forgotten after a day', () => {
  const store = storeWith([{ session: 'crashed', at: ago(25 * 60) }, { session: 'other', kind: 'doorbell_rang', at: ago(1) }])
  assert.equal(store.view(NOW).roles.assistant.state, 'idle')
})

test('recent keeps the last 20 events, newest first, without other subagents or limits', () => {
  const list = Array.from({ length: 25 }, (_, i) => ({ kind: 'doorbell_rang', session: null, at: ago(30 - i) }))
  list.push({ kind: 'subagent_start', agentType: null, at: ago(2) })
  list.push({ kind: 'limits', session: null, at: ago(1), data: { fiveHour: null, sevenDay: null } })
  const { recent, limits } = storeWith(list).view(NOW)
  assert.equal(recent.length, 20)
  assert.equal(recent[0].at, ago(6))
  assert.deepEqual(Object.keys(recent[0]).sort(), ['agentType', 'at', 'kind', 'repo'])
  assert.deepEqual(limits, { fiveHour: null, sevenDay: null, asOf: ago(1) })
})
