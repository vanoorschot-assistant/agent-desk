// Agent events from the hooks and the doorbell on the agent VM: who started,
// who stopped, and the plan limits from Claude Code's status line. Names and
// states only: an event carries no prompt, tool input or file content, and
// anything else in a body is dropped. Format: docs/ingest.md.
//
// The state lives in memory. After a restart nothing is known until the next
// event, and the feed says so instead of guessing.

import { REPO, isTime } from './usage.js'
import { SUBAGENT_ROLES } from './roles.js'

const KINDS = new Set(['session_start', 'session_end', 'subagent_start', 'subagent_stop', 'stop', 'doorbell_rang', 'doorbell_done', 'limits'])
const SESSION_KINDS = new Set(['session_start', 'session_end', 'subagent_start', 'subagent_stop', 'stop'])
const AGENT_TYPES = new Set(SUBAGENT_ROLES.map((r) => r.id))
const RUN_RESULTS = new Set(['ok', 'failed'])
const SESSION = /^[A-Za-z0-9_.:-]{1,100}$/
const MAX_BODY_BYTES = 4 * 1024

// "Working" with no event for this long shows as "stale": a lost stop event
// shouldn't leave a role busy forever.
export const STALE_MS = 20 * 60 * 1000
// A session or doorbell run that never sent its end (a crash) is forgotten
// after a day.
const FORGET_MS = 24 * 60 * 60 * 1000
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const RECENT_MAX = 20

const ROLES = ['assistant', ...AGENT_TYPES]
// Subagents that are not a role on the desk (agentType null) still show
// that the Secretary is at work; they are counted under this key.
const OTHER_SUBAGENT = 'other'

function parseWindow(w) {
  if (w === undefined || w === null) return null
  const pct = w.usedPct
  if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 100) throw new Error('bad usedPct')
  if (!isTime(w.resetsAt)) throw new Error('bad resetsAt')
  return { usedPct: pct, resetsAt: new Date(w.resetsAt).toISOString() }
}

function parseData(e) {
  if (e.kind === 'limits') {
    if (!e.data || typeof e.data !== 'object') throw new Error('bad limits')
    return { fiveHour: parseWindow(e.data.fiveHour), sevenDay: parseWindow(e.data.sevenDay) }
  }
  // A result the desk doesn't know is kept as unknown, not refused: the
  // run itself did end.
  if (e.kind === 'doorbell_done') return { result: RUN_RESULTS.has(e.data?.result) ? e.data.result : null }
  return {}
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

  const data = parseData(e)
  const at = new Date(Math.min(Date.parse(e.at), now)).toISOString()
  return { kind: e.kind, session, agentType, repo, at, data }
}

// Whether an event says something about a role, also when the role's state
// stays the same (a subagent_stop of a worker that started before a restart).
function isAbout(e, role) {
  if (role === 'assistant') return e.kind.startsWith('doorbell_') || e.kind.startsWith('subagent_')
  return e.kind.startsWith('subagent_') && e.agentType === role
}

// When "No sign of life for …" next reads differently. The text is since()
// in src/feed.js, which rounds: whole minutes in the first hour, then hours,
// which go up at each half hour (1 h until 1.5 h, then 2 h).
function nextTextChange(lastAt, now) {
  const elapsed = now - lastAt
  if (elapsed < HOUR - MINUTE / 2) return lastAt + (Math.floor(elapsed / MINUTE) + 1) * MINUTE
  return lastAt + (Math.floor((elapsed - HOUR / 2) / HOUR) + 1) * HOUR + HOUR / 2
}

export function createEventStore() {
  const sessions = new Map() // id -> { lastAt, subagents: Map(agentType or OTHER_SUBAGENT -> count) }
  // The doorbell's Secretary run: from doorbell_rang until doorbell_done.
  let run = { active: false, result: null }
  // The newest event from the agent VM (limits aside): during a doorbell run
  // any of them is a sign of life, as the doorbell can't tell the desk which
  // session it started.
  let lastSignOfLife = null
  const sinceByRole = Object.fromEntries(ROLES.map((r) => [r, null]))
  let recent = [] // newest first
  let limits = null

  const subagentCount = (s, role) => (role === 'assistant' ? [...s.subagents.values()].reduce((a, b) => a + b, 0) : (s.subagents.get(role) ?? 0))

  // When a busy role last showed a sign of life, or null when it isn't busy.
  // The Secretary is busy during a doorbell run, and in any session (also
  // one Sebastiaan started himself) while a subagent works. A session that
  // only started is not busy, so an empty session can't hide anything.
  function busySince(role) {
    const times = [...sessions.values()].filter((s) => subagentCount(s, role) > 0).map((s) => Date.parse(s.lastAt))
    if (role === 'assistant' && run.active) times.push(Date.parse(lastSignOfLife))
    return times.length ? Math.max(...times) : null
  }

  function roleState(role, now) {
    const lastAt = busySince(role)
    if (lastAt === null) return { state: 'idle', lastAt: null }
    return { state: now - lastAt > STALE_MS ? 'stale' : 'working', lastAt }
  }

  function updateSession(e) {
    if (e.kind === 'session_end') {
      sessions.delete(e.session)
      return
    }
    const s = sessions.get(e.session) ?? { lastAt: e.at, subagents: new Map() }
    sessions.set(e.session, s)
    if (Date.parse(e.at) > Date.parse(s.lastAt)) s.lastAt = e.at
    // A `stop` ends the main agent's turn, not its subagents: one started in
    // the background goes on working, and its subagent_stop (an async hook)
    // may arrive after the `stop`. Only subagent events change the count.
    if (!e.kind.startsWith('subagent_')) return
    const type = e.agentType ?? OTHER_SUBAGENT
    const count = (s.subagents.get(type) ?? 0) + (e.kind === 'subagent_start' ? 1 : -1)
    if (count > 0) s.subagents.set(type, count)
    else s.subagents.delete(type)
  }

  function updateRun(e) {
    run = e.kind === 'doorbell_rang' ? { active: true, result: null } : { active: false, result: e.data.result ?? null }
  }

  function forgetOld(at) {
    for (const [id, s] of sessions) {
      if (at - Date.parse(s.lastAt) > FORGET_MS) sessions.delete(id)
    }
    if (run.active && at - Date.parse(lastSignOfLife) > FORGET_MS) run = { active: false, result: null }
  }

  function apply(e) {
    if (e.kind === 'limits') {
      limits = { ...e.data, asOf: e.at }
      return
    }
    const at = Date.parse(e.at)
    // Before this event counts as a sign of life: a day of silence ended a run.
    forgetOld(at)
    const before = ROLES.map((r) => roleState(r, at).state)
    if (!lastSignOfLife || at > Date.parse(lastSignOfLife)) lastSignOfLife = e.at
    if (SESSION_KINDS.has(e.kind)) updateSession(e)
    else updateRun(e)
    ROLES.forEach((r, i) => {
      if (roleState(r, at).state !== before[i] || (sinceByRole[r] === null && isAbout(e, r))) sinceByRole[r] = e.at
    })
    // Subagents that are not a role on the desk don't get a line.
    const isOtherSubagent = e.kind.startsWith('subagent_') && !e.agentType
    if (!isOtherSubagent) recent = [{ at: e.at, kind: e.kind, agentType: e.agentType, repo: e.repo, data: e.data }, ...recent].slice(0, RECENT_MAX)
  }

  // What the feed needs at time `now`. Per role: `since` is when its state
  // last changed (a role that went stale changed at its last sign of life +
  // STALE_MS), or null when nothing is known since the desk started;
  // `lastSignOfLifeAt` is set while it is busy. `lastRunResult` is how the
  // last doorbell run ended, or null during a run or when unknown.
  function view(now = Date.now()) {
    const roles = {}
    for (const r of ROLES) {
      const { state, lastAt } = roleState(r, now)
      roles[r] = {
        state,
        since: state === 'stale' ? new Date(lastAt + STALE_MS).toISOString() : sinceByRole[r],
        lastSignOfLifeAt: lastAt === null ? null : new Date(lastAt).toISOString()
      }
    }
    return { roles, lastRunResult: run.active ? null : run.result, recent: [...recent], limits }
  }

  // When the feed changes without a new event, so it can be pushed then: a
  // working role turns stale, and a stale role's "no sign of life for N min"
  // goes up every whole minute. Null when nothing will change by itself.
  function nextUpdateAt(now = Date.now()) {
    const times = ROLES.map((r) => roleState(r, now))
      .filter((s) => s.state !== 'idle')
      .map((s) => (s.state === 'working' ? s.lastAt + STALE_MS : nextTextChange(s.lastAt, now)))
    return times.length ? Math.min(...times) : null
  }

  return { apply, view, nextUpdateAt }
}
