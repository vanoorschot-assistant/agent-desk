// Reads what happened in the watched repos through GitHub's REST API, with a
// read-only token per owner. Uses ETags, so unchanged answers (304) don't
// count against the hourly limit.
// Docs: https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api

const API = 'https://api.github.com'
const DAY = 24 * 60 * 60 * 1000

export function createGitHub(config, { fetchImpl = globalThis.fetch } = {}) {
  const cache = new Map() // url -> { etag, data }

  async function get(path, owner) {
    const url = `${API}${path}`
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'agent-desk'
    }
    const token = config.githubTokens[owner.toLowerCase()]
    if (token) headers.Authorization = `Bearer ${token}`
    const hit = cache.get(url)
    if (hit?.etag) headers['If-None-Match'] = hit.etag

    const res = await fetchImpl(url, { headers })
    if (res.status === 304 && hit) return hit.data
    if (!res.ok) throw new Error(`GitHub ${path} answered ${res.status}`)
    const data = await res.json()
    const etag = res.headers?.get?.('etag')
    cache.set(url, { etag, data })
    return data
  }

  return { get }
}

// Who did something, as one of the feed's roles.
export function roleOf(login, config, { paCommit = false, review = false } = {}) {
  if (!login) return null
  if (login.toLowerCase() === config.assistantLogin.toLowerCase()) return review ? 'reviewer' : 'assistant'
  if (login.toLowerCase() === config.ownerLogin.toLowerCase()) return paCommit ? 'pa' : 'me'
  if (login.toLowerCase() === 'github-actions[bot]') return 'builder'
  return null // someone else: not shown
}

// Who wrote a pull request. Work from the assistant comes from its fork; work
// from the PA is pushed as Sebastiaan, but its commits carry the PA's email.
export function authorRole(pr, by, config, paShas) {
  if (pr.headOwner && pr.headOwner.toLowerCase() === config.assistantLogin.toLowerCase()) return 'assistant'
  if (pr.byPa || (pr.headSha && paShas.has(pr.headSha))) return roleOf(config.ownerLogin, config, { paCommit: true })
  return roleOf(by ?? pr.author, config)
}

const WHO = { me: 'Sebastiaan', pa: 'PA', assistant: 'assistant', reviewer: 'reviewer', builder: 'builder' }

// One GitHub event as an activity line. Returns null for events we don't show.
// `text` is the full line; `publicText` is what the public feed may show.
// `prs` is what the pull-request list knows per number: the event feed itself
// leaves out titles and whether a PR was merged. `issueTitles` is the current
// title per issue number, from the issue list.
export function describeEvent(ev, repo, config, paShas, prs = new Map(), issueTitles = new Map()) {
  const p = ev.payload ?? {}
  const by = ev.actor?.login
  const hidden = (what) => `${what} · private repo`
  const show = (full, generic, publicFull = full) => ({ text: full, publicText: repo.private ? hidden(generic) : publicFull })
  let role
  let line

  switch (ev.type) {
    case 'PushEvent': {
      const isPa = paShas.has(p.head)
      role = roleOf(by, config, { paCommit: isPa })
      const n = p.size ?? p.commits?.length
      const branch = String(p.ref ?? '').replace('refs/heads/', '')
      const commits = n ? `${n} commit${n === 1 ? '' : 's'}` : 'commits'
      line = show(`pushed ${commits} to ${repo.name}/${branch}`, `pushed ${commits}`)
      break
    }
    case 'PullRequestEvent': {
      const number = p.pull_request?.number ?? p.number
      const known = prs.get(number) ?? {}
      const pr = { ...known, ...p.pull_request }
      // The payload keeps the title from when the event happened; the list has
      // the current one, so a renamed title (e.g. one that named a private
      // repo) doesn't come back. The payload's is only for PRs the list lacks.
      const title = known.title ?? pr.title ?? ''
      const ref = `${repo.name}#${number}`
      const withTitle = (verb) => (title ? `${verb} ${ref} — ${title}` : `${verb} ${ref}`)
      if (p.action === 'opened') {
        role = authorRole(known, by, config, paShas)
        line = show(withTitle('opened'), 'opened a PR')
      } else if (p.action === 'merged' || (p.action === 'closed' && (pr.merged || known.mergedAt))) {
        // Newer event payloads say 'merged'; older ones 'closed' plus a flag.
        role = roleOf(by, config)
        line = show(withTitle('merged'), 'merged a PR')
      } else return null
      break
    }
    case 'PullRequestReviewEvent': {
      const pr = p.pull_request ?? {}
      const ref = `${repo.name}#${pr.number}`
      role = roleOf(by, config, { review: true })
      const state = String(p.review?.state ?? '').toLowerCase()
      if (state === 'approved') line = show(`approved ${ref}`, 'approved a PR')
      else if (state === 'changes_requested') line = show(`asked for changes on ${ref}`, 'asked for changes')
      else line = show(`reviewed ${ref}`, 'reviewed a PR')
      break
    }
    case 'IssuesEvent': {
      const issue = p.issue ?? {}
      const ref = `${repo.name}#${issue.number}`
      role = roleOf(by, config)
      if (p.action === 'opened') {
        // The payload keeps the title from when the issue was opened; a renamed
        // title may still name a private repo. The public line only shows the
        // list's current title; the owner's line may fall back to the payload's.
        const current = issueTitles.get(issue.number)
        const withTitle = (title) => (title ? `created ${ref} — ${title}` : `created ${ref}`)
        line = show(withTitle(current ?? issue.title), 'created a task', withTitle(current))
      } else if (p.action === 'closed') line = show(`closed ${ref}`, 'closed a task')
      else return null
      break
    }
    case 'IssueCommentEvent': {
      const ref = `${repo.name}#${p.issue?.number}`
      role = roleOf(by, config)
      line = show(`commented on ${ref}`, 'commented on a task')
      break
    }
    default:
      return null
  }
  if (!role) return null
  return { at: ev.created_at, role, who: WHO[role], repo: repo.fullName, private: repo.private, ...line }
}

// Everything about one repo the feed needs.
export async function readRepo(gh, fullName, config, now = Date.now()) {
  const [owner, name] = fullName.split('/')
  const since = new Date(now - 7 * DAY).toISOString()
  const base = `/repos/${owner}/${name}`

  const info = await gh.get(base, owner)
  const repo = { fullName, owner, name, private: Boolean(info.private) }

  const [events, pulls, issues, commits] = await Promise.all([
    gh.get(`${base}/events?per_page=50`, owner),
    gh.get(`${base}/pulls?state=all&sort=updated&direction=desc&per_page=30`, owner),
    gh.get(`${base}/issues?state=all&since=${encodeURIComponent(since)}&per_page=50`, owner),
    gh.get(`${base}/commits?since=${encodeURIComponent(new Date(now - DAY).toISOString())}&per_page=50`, owner)
  ])
  const runs = repo.private ? await gh.get(`${base}/actions/runs?per_page=5`, owner) : { workflow_runs: [] }

  // Commits written by the PA (the Claude app pushes as Sebastiaan, but with
  // its own author email).
  const paEmails = new Set(config.paEmails.map((e) => e.toLowerCase()))
  const isPaCommit = (c) => paEmails.has(String(c.commit?.author?.email ?? '').toLowerCase())
  const paCommits = commits.filter(isPaCommit)
  const paShas = new Set(paCommits.map((c) => c.sha))

  // What the pull-request list knows, per number. Open PRs opened as
  // Sebastiaan get one more look: are their commits the PA's?
  const prs = new Map()
  for (const pr of pulls) {
    const entry = { title: pr.title, mergedAt: pr.merged_at ?? null, headOwner: pr.head?.repo?.owner?.login ?? null, headSha: pr.head?.sha ?? null, author: pr.user?.login, byPa: false }
    if (pr.state === 'open' && pr.user?.login?.toLowerCase() === config.ownerLogin.toLowerCase() && entry.headOwner?.toLowerCase() !== config.assistantLogin.toLowerCase()) {
      try {
        const prCommits = await gh.get(`${base}/pulls/${pr.number}/commits?per_page=50`, owner)
        entry.byPa = prCommits.length > 0 && prCommits.every(isPaCommit)
      } catch {
        entry.byPa = false
      }
    }
    prs.set(pr.number, entry)
  }

  const realIssues = issues.filter((i) => !i.pull_request)
  const issueTitles = new Map(realIssues.map((i) => [i.number, i.title]))
  const activity = events.map((ev) => describeEvent(ev, repo, config, paShas, prs, issueTitles)).filter(Boolean)

  const hasLabel = (item) => (item.labels ?? []).some((l) => (l.name ?? l) === config.waitingLabel)

  const openTasks = [
    ...pulls
      .filter((pr) => pr.state === 'open')
      .map((pr) => ({ kind: 'pr', number: pr.number, title: pr.title, url: pr.html_url, by: authorRole(prs.get(pr.number), pr.user?.login, config, paShas) === 'assistant' ? config.assistantLogin : pr.user?.login, updatedAt: pr.updated_at, waiting: hasLabel(pr) || !pr.draft, draft: Boolean(pr.draft) })),
    ...realIssues
      .filter((i) => i.state === 'open')
      .map((i) => ({ kind: 'issue', number: i.number, title: i.title, url: i.html_url, by: i.user?.login, updatedAt: i.updated_at, waiting: hasLabel(i), draft: false }))
  ].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))

  const mergedPrs = pulls.filter((pr) => pr.merged_at && Date.parse(pr.merged_at) >= now - 7 * DAY)
  const closedIssues = realIssues.filter((i) => i.state === 'closed' && Date.parse(i.closed_at) >= now - 7 * DAY)

  const latestRun = runs.workflow_runs?.[0]
  return {
    repo,
    activity,
    openTasks,
    mergedPrs7d: mergedPrs.length,
    closedIssues7d: closedIssues.length,
    latestMerged: mergedPrs.sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at))[0] ?? null,
    paLastAt: paCommits[0]?.commit?.author?.date ?? null,
    paShas,
    prs,
    builder: repo.private
      ? { running: runs.workflow_runs?.some((r) => r.status === 'in_progress' || r.status === 'queued') ?? false, lastRunAt: latestRun?.updated_at ?? null }
      : null
  }
}

// The conversation of one merged pull request: opened, reviews, comments, merged.
export async function readThread(gh, repo, pr, config, paShas) {
  const base = `/repos/${repo.owner}/${repo.name}`
  const [reviews, comments] = await Promise.all([
    gh.get(`${base}/pulls/${pr.number}/reviews?per_page=30`, repo.owner),
    gh.get(`${base}/issues/${pr.number}/comments?per_page=30`, repo.owner)
  ])
  const firstLine = (s) => String(s ?? '').split('\n').find((l) => l.trim()) ?? ''
  const cut = (s) => (s.length > 160 ? `${s.slice(0, 157)}…` : s)

  const openedBy = authorRole({ headOwner: pr.head?.repo?.owner?.login, headSha: pr.head?.sha }, pr.user?.login, config, paShas)
  const messages = [
    { at: pr.created_at, role: openedBy, text: cut(`Opened: ${pr.title}`), generic: 'Opens a pull request.' },
    ...reviews
      .filter((r) => r.submitted_at)
      .map((r) => {
        const state = String(r.state).toLowerCase()
        const generic = state === 'approved' ? 'Approves.' : state === 'changes_requested' ? 'Asks for changes.' : 'Reviews the change.'
        return { at: r.submitted_at, role: roleOf(r.user?.login, config, { review: true }), text: cut(firstLine(r.body) || generic), generic }
      }),
    ...comments.map((c) => ({ at: c.created_at, role: roleOf(c.user?.login, config), text: cut(firstLine(c.body)), generic: 'Comments.' })),
    { at: pr.merged_at, role: roleOf(pr.merged_by?.login ?? config.ownerLogin, config), text: 'Merged.', generic: 'Merges. Nothing ships without this step.' }
  ]
    .filter((m) => m.role && m.at)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .slice(-8)

  return { repo, number: pr.number, title: pr.title, url: pr.html_url, messages }
}
