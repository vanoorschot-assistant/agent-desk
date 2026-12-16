// Builds the two feeds the page reads (format: HobbyHub docs/agent-desk-feed.md).
// Everything private goes through `priv()`, and the public feed is checked at
// the end for any private repo name. If one slipped through, nothing is
// served rather than a leak.

import { isOk } from './healthchecks.js'

const ACTIVE_MS = 5 * 60 * 1000

export function since(iso, now) {
  if (!iso) return ''
  const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60000))
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min`
  const h = Math.round(m / 60)
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`
}

const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

// Public names for Healthchecks checks; first match wins.
const HEALTH_NAMES = [
  [/web/i, 'web'],
  [/agent/i, 'agents'],
  [/builder/i, 'builder'],
  [/alert/i, 'alerts'],
  [/pve|host|heartbeat/i, 'host']
]

// Two checks can still end up with the same public name; number them then,
// so the page never shows the same tile name twice.
function publicCheckNames(names) {
  const base = names.map((n) => HEALTH_NAMES.find(([re]) => re.test(n))?.[1] ?? 'server')
  const seen = new Map()
  return base.map((b) => {
    const count = (seen.get(b) ?? 0) + 1
    seen.set(b, count)
    return count === 1 ? b : `${b} ${count}`
  })
}

export function buildFeed(viewer, { snapshot, usage, health, now = Date.now() }) {
  const owner = viewer === 'owner'
  const priv = (real, hidden, isPrivate = true) => (owner || !isPrivate ? real : hidden)
  const repos = snapshot?.repos ?? []

  // --- who is doing what -------------------------------------------------
  const fresh = (iso) => Boolean(iso) && now - Date.parse(iso) < ACTIVE_MS
  const assistantActive = Boolean(usage?.assistant?.active && fresh(usage.sentAt))
  const reviewerActive = Boolean(usage?.reviewer?.active && fresh(usage.sentAt))
  const builders = repos.map((r) => r.builder).filter(Boolean)
  const builderRunning = builders.some((b) => b.running)
  const builderLast = builders.map((b) => b.lastRunAt).filter(Boolean).sort().at(-1) ?? null
  const paLast = repos.map((r) => r.paLastAt).filter(Boolean).sort().at(-1) ?? null

  const allTasks = repos.flatMap((r) => r.openTasks.map((t) => ({ ...t, repo: r.repo })))
  const waitingTasks = allTasks.filter((t) => t.waiting)
  const assistantTask = allTasks.find((t) => t.by?.toLowerCase() === 'vanoorschot-assistant')

  const working = [assistantActive, reviewerActive, builderRunning].filter(Boolean).length
  const idleFor = (iso) => (iso ? `idle ${since(iso, now)}` : 'idle')

  let statusText = 'idle'
  if (working) {
    statusText =
      assistantTask && assistantActive
        ? priv(`working on ${assistantTask.repo.name}#${assistantTask.number}`, 'working on 1 task', assistantTask.repo.private)
        : `${working} agent${working === 1 ? '' : 's'} working`
  }

  // --- activity ------------------------------------------------------------
  const activity = repos
    .flatMap((r) => r.activity)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, 10)
    .map((e) => ({ at: e.at, role: e.role, who: e.who, text: owner ? e.text : e.publicText }))

  // --- the map -------------------------------------------------------------
  const agentFor = (r) => {
    const last = r.activity.find((e) => e.role === 'assistant' || e.role === 'pa' || e.role === 'builder')
    if (last?.role === 'assistant') return 'assistant'
    if (r.builder && !last) return 'builder'
    return last?.role ?? (r.repo.private ? 'assistant' : 'pa')
  }
  const repoNode = (r) => ({
    name: priv(r.repo.name, 'private repo', r.repo.private),
    agent: agentFor(r),
    tasks: r.openTasks.slice(0, 2).map((t) => ({
      text: priv(cut(t.title ?? '', 24), 'private task', r.repo.private),
      status: t.draft ? 'draft' : t.kind === 'pr' ? 'in review' : 'open',
      state: t.by?.toLowerCase() === 'vanoorschot-assistant' && assistantActive ? 'working' : 'idle'
    }))
  })

  const map = {
    pillar: { roles: 4, sessions: usage?.sessions24h ?? 0, working },
    agents: [
      { id: 'pa', name: 'PA', note: 'Claude app', side: 'left', state: 'idle', status: idleFor(paLast), star: true },
      { id: 'reviewer', name: 'Reviewer', note: 'subagent', side: 'left', state: reviewerActive ? 'working' : 'idle', status: reviewerActive ? 'reviewing' : idleFor(usage?.reviewer?.lastActivityAt) },
      { id: 'me', name: 'Sebastiaan', side: 'left', state: 'waiting', status: `${waitingTasks.length} waiting` },
      { id: 'assistant', name: 'Assistant', note: 'agent VM', side: 'right', state: assistantActive ? 'working' : 'idle', status: assistantActive ? 'working' : idleFor(usage?.assistant?.lastActivityAt), star: true },
      { id: 'builder', name: 'Builder', note: 'CI runner', side: 'right', state: builderRunning ? 'working' : 'idle', status: builderRunning ? 'testing' : idleFor(builderLast) },
      { id: 'worker', name: 'Worker', side: 'right', state: 'empty', status: 'planned' }
    ],
    groups: [
      { side: 'left', label: 'PUBLIC REPOS', repos: repos.filter((r) => !r.repo.private).map(repoNode) },
      { side: 'right', label: 'PRIVATE REPOS', repos: repos.filter((r) => r.repo.private).map(repoNode) }
    ],
    links: reviewerActive ? [{ from: 'reviewer', to: 'assistant', kind: 'review' }] : []
  }

  // --- usage -----------------------------------------------------------------
  const knownPublic = new Set(repos.filter((r) => !r.repo.private).flatMap((r) => [r.repo.name, r.repo.fullName]))
  const days = (usage?.days ?? []).slice(-14).map(({ date, tokens }) => ({ date, tokens }))
  const tokens14 = days.reduce((n, d) => n + d.tokens, 0)
  const byRepo = new Map()
  for (const x of usage?.repos ?? []) {
    // A repo we don't know as public counts as private: the safe side.
    const name = owner || knownPublic.has(x.repo) ? x.repo.split('/').pop() : 'private repos'
    byRepo.set(name, (byRepo.get(name) ?? 0) + x.tokens)
  }
  const repoTotal = [...byRepo.values()].reduce((a, b) => a + b, 0) || 1
  const split = [...byRepo.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, t]) => ({ name, pct: Math.round((100 * t) / repoTotal) }))

  // --- one finished task ------------------------------------------------------
  const t = snapshot?.thread
  const thread = t
    ? {
        title: priv(`${t.repo.name}#${t.number} · ${cut(t.title, 40)}`, 'task in a private repo · content hidden', t.repo.private),
        url: owner || !t.repo.private ? t.url : null,
        messages: t.messages.map((m) => ({
          at: m.at,
          role: m.role,
          who: { me: 'Sebastiaan', pa: 'PA', assistant: 'assistant', reviewer: 'reviewer', builder: 'builder' }[m.role],
          text: priv(m.text, m.generic, t.repo.private)
        }))
      }
    : { title: 'no finished task yet this week', url: null, messages: [] }

  // --- server ---------------------------------------------------------------------
  const checks = health ?? []
  const uptimes = checks.map((c) => c.uptime).filter((u) => typeof u === 'number')
  const publicNames = publicCheckNames(checks.map((c) => c.name))
  const healthTiles = checks.map((c, i) => ({
    name: owner ? c.name : publicNames[i],
    ok: isOk(c.status),
    text: owner ? `${c.status} · last ping ${since(c.lastPing, now) || 'never'}${c.lastPing ? ' ago' : ''}` : isOk(c.status) ? 'running' : 'needs attention'
  }))

  const waiting = owner
    ? waitingTasks.slice(0, 5).map((w) => ({
        title: `${w.kind === 'pr' ? 'Review' : 'Answer'} ${w.repo.name}#${w.number} — ${w.title}`,
        meta: w.kind === 'pr' ? 'pull request waiting for you' : `labelled ${'needs-sebastiaan'}`,
        at: w.updatedAt,
        url: w.url,
        action: w.kind === 'pr' ? 'Review PR' : 'Answer'
      }))
    : []

  const latest = activity[0] ? { text: activity[0].text, at: activity[0].at } : { text: 'no activity yet', at: new Date(now).toISOString() }

  return {
    version: 1,
    viewer: owner ? 'owner' : 'public',
    generatedAt: new Date(now).toISOString(),
    status: { state: working ? 'working' : 'idle', text: statusText },
    latest,
    stats: {
      tasksDone7d: repos.reduce((n, r) => n + r.mergedPrs7d + r.closedIssues7d, 0),
      prsMerged7d: repos.reduce((n, r) => n + r.mergedPrs7d, 0),
      waiting: waitingTasks.length,
      roles: 4,
      uptime30d: uptimes.length ? Math.min(...uptimes) : null
    },
    waiting,
    map,
    activity,
    usage: { days, sessions: (usage?.days ?? []).slice(-14).reduce((n, d) => n + d.sessions, 0), tokens: tokens14, splitLabel: 'by repo', split },
    thread,
    health: healthTiles
  }
}

// Last line of defence: the public feed may not mention a private repo.
export function assertNoPrivateNames(feed, snapshot) {
  const text = JSON.stringify(feed).toLowerCase()
  for (const r of snapshot?.repos ?? []) {
    if (!r.repo.private) continue
    // Match the name as a whole word-ish token, e.g. "link-pilot" or "assistant#12".
    const names = [r.repo.fullName.toLowerCase(), `${r.repo.name.toLowerCase()}#`, `${r.repo.name.toLowerCase()}/`]
    if (r.repo.name.length > 3 && !['assistant'].includes(r.repo.name.toLowerCase())) names.push(r.repo.name.toLowerCase())
    for (const n of names) {
      if (text.includes(n)) throw new Error('public feed would show a private repo')
    }
  }
}
