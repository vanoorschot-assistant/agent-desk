// Agent events from the hooks and the doorbell on the agent VM: who started,
// who stopped, and the plan limits from Claude Code's status line. Names and
// states only: an event carries no prompt, tool input or file content, and
// anything else in a body is dropped. Format: docs/ingest.md.
//
// The state lives in memory. After a restart every role shows idle until the
// next event, which is the honest answer: we don't know.

import { REPO, isTime } from './usage.js'

const KINDS = new Set(['session_start', 'session_end', 'subagent_start', 'subagent_stop', 'stop', 'doorbell_rang', 'doorbell_done', 'limits'])
const SESSION_KINDS = new Set(['session_start', 'session_end', 'subagent_start', 'subagent_stop', 'stop'])
const AGENT_TYPES = new Set(['worker', 'reviewer'])
const SESSION = /^[A-Za-z0-9_.:-]{1,100}$/
const MAX_BODY_BYTES = 4 * 1024

// "Working" with no event for this long shows as "stale": a lost stop event
// shouldn't leave a role busy forever.
export const STALE_MS = 20 * 60 * 1000
// A session that never sent its end event (a crash) is forgotten after a day.
const FORGET_MS = 24 * 60 * 60 * 1000
const RECENT_MAX = 20

const ROLES = ['assistant', 'worker', 'reviewer']

function parseWindow(w) {
  if (w === undefined || w === null) return null
  const pct = w.usedPct
  if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 100) throw new Error('bad usedPct')
  if (!isTime(w.resetsAt)) throw new Error('bad resetsAt')
  return { usedPct: pct, resetsAt: new Date(w.resetsAt).toISOString() }
}

// Returns a clean copy of the event, or throws with the reason. A time in
// the future (a clock running ahead) counts as now, so it can't keep a role
// from ever going stale.
export function parseAgentEvent(body, now = Date.now()) {
  if (typeof body !== 'string' || Buffer.byteLength(body) > MAX_BODY_BYTES) throw new Error('body too large')
  let e
  try {
    e = JSON.parse(body)
  } catch {
    throw new Error('not JSON')
  }
  if (!KINDS.has(e?.kind)) throw new Error('unknown kind')
  const session = e.session ?? null
  if (session !== null && !SESSION.test(String(session))) throw new Error('bad session')
  if (session === null && SESSION_KINDS.has(e.kind)) throw new Error('missing session')
  const agentType = e.agentType ?? null
  if (agentType !== null && !AGENT_TYPES.has(agentType)) throw new Error('bad agentType')
  const repo = e.repo ?? null
  if (repo !== null && !REPO.test(String(repo))) throw new Error('bad repo')
  if (!isTime(e.at)) throw new Error('bad at')

  let data = {}
  if (e.kind === 'limits') {
    if (!e.data || typeof e.data !== 'object') throw new Error('bad limits')
    data = { fiveHour: parseWindow(e.data.fiveHour), sevenDay: parseWindow(e.data.sevenDay) }
  }
  const at = new Date(Math.min(Date.parse(e.at), now)).toISOString()
  return { kind: e.kind, session, agentType, repo, at, data }
}

export function createEventStore() {
  const sessions = new Map() // id -> { lastAt, working, subagents: Map(agentType -> count) }
  const sinceByRole = Object.fromEntries(ROLES.map((r) => [r, null]))
  let recent = [] // newest first
  let limits = null

  // The sessions that keep a role busy right now.
  function busySessions(role) {
    const all = [...sessions.values()]
    return role === 'assistant' ? all.filter((s) => s.working) : all.filter((s) => (s.subagents.get(role) ?? 0) > 0)
  }

  function roleState(role, now) {
    const busy = busySessions(role)
    if (!busy.length) return { state: 'idle', lastAt: null }
    const lastAt = Math.max(...busy.map((s) => Date.parse(s.lastAt)))
    return { state: now - lastAt > STALE_MS ? 'stale' : 'working', lastAt }
  }

  function updateSession(e) {
    if (e.kind === 'session_end') {
      sessions.delete(e.session)
      return
    }
    const s = sessions.get(e.session) ?? { lastAt: e.at, working: false, subagents: new Map() }
    sessions.set(e.session, s)
    if (Date.parse(e.at) > Date.parse(s.lastAt)) s.lastAt = e.at
    if (e.kind === 'stop') {
      // The main agent finished its turn, so its subagents are done too.
      s.working = false
      s.subagents.clear()
      return
    }
    s.working = true
    if (!e.agentType) return
    const count = (s.subagents.get(e.agentType) ?? 0) + (e.kind === 'subagent_start' ? 1 : e.kind === 'subagent_stop' ? -1 : 0)
    if (count > 0) s.subagents.set(e.agentType, count)
    else s.subagents.delete(e.agentType)
  }

  function forgetOldSessions(at) {
    for (const [id, s] of sessions) {
      if (at - Date.parse(s.lastAt) > FORGET_MS) sessions.delete(id)
    }
  }

  function apply(e) {
    if (e.kind === 'limits') {
      limits = { ...e.data, asOf: e.at }
      return
    }
    const at = Date.parse(e.at)
    const before = ROLES.map((r) => roleState(r, at).state)
    if (SESSION_KINDS.has(e.kind)) updateSession(e)
    forgetOldSessions(at)
    ROLES.forEach((r, i) => {
      if (roleState(r, at).state !== before[i]) sinceByRole[r] = e.at
    })
    // Subagents other than the worker and the reviewer are not a role on the desk.
    const isOtherSubagent = e.kind.startsWith('subagent_') && !e.agentType
    if (!isOtherSubagent) recent = [{ at: e.at, kind: e.kind, agentType: e.agentType, repo: e.repo }, ...recent].slice(0, RECENT_MAX)
  }

  // What the feed needs at time `now`. `since` is when the role's state last
  // changed; a role that went stale changed at its last event + STALE_MS.
  function view(now = Date.now()) {
    const roles = {}
    for (const r of ROLES) {
      const { state, lastAt } = roleState(r, now)
      const since = state === 'stale' ? new Date(lastAt + STALE_MS).toISOString() : sinceByRole[r]
      roles[r] = { state, since }
    }
    return { roles, recent: [...recent], limits }
  }

  // When the next working role turns stale, so the feed can be pushed then.
  function nextStaleAt(now = Date.now()) {
    const times = ROLES.map((r) => roleState(r, now))
      .filter((s) => s.state === 'working')
      .map((s) => s.lastAt + STALE_MS)
    return times.length ? Math.min(...times) : null
  }

  return { apply, view, nextStaleAt }
}
