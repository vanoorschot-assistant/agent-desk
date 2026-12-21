// Reads what happened in the watched repos through GitHub's REST API, with a
// read-only token per owner. Uses ETags, so unchanged answers (304) don't
// count against the hourly limit.
// Docs: https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api

const API = 'https://api.github.com'
const DAY = 24 * 60 * 60 * 1000

export function createGitHub(config, { fetchImpl = globalThis.fetch } = {}) {
  const cache = new Map() // url -> { etag, data, link }

  // The answer with its Link header (pagination).
  async function request(path, owner) {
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
    if (res.status === 304 && hit) return hit
    if (!res.ok) throw new Error(`GitHub ${path} answered ${res.status}`)
    const answer = { etag: res.headers?.get?.('etag'), data: await res.json(), link: res.headers?.get?.('link') ?? null }
    cache.set(url, answer)
    return answer
  }

  const get = async (path, owner) => (await request(path, owner)).data

  // The newest items of a list GitHub gives oldest first: its last page,
  // found through the Link header.
  async function getNewest(path, owner) {
    const first = await request(path, owner)
    const last = first.link?.match(/<([^>]+)>;\s*rel="last"/)?.[1]
    return last?.startsWith(`${API}/`) ? get(last.slice(API.length), owner) : first.data
  }

  return { get, getNewest }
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
// `text` is the full line; `publicText` is what the public feed may show;
// `publicPlain` is that line without titles or branch names, for when those
// name a private repo.
// `prs` is what the pull-request list knows per number: the event feed itself
// leaves out titles and whether a PR was merged. `issueTitles` is the current
// title per issue number, from the issue list.
export function describeEvent(ev, repo, config, paShas, prs = new Map(), issueTitles = new Map()) {
  const p = ev.payload ?? {}
  const by = ev.actor?.login
  const hidden = (what) => `${what} · private repo`
  const show = (full, generic, publicFull = full, plain = publicFull) => ({
    text: full,
    publicText: repo.private ? hidden(generic) : publicFull,
    publicPlain: repo.private ? hidden(generic) : plain
  })
  let role
  let line

  switch (ev.type) {
    case 'PushEvent': {
      const isPa = paShas.has(p.head)
      role = roleOf(by, config, { paCommit: isPa })
      const n = p.size ?? p.commits?.length
      const branch = String(p.ref ?? '').replace('refs/heads/', '')
      const commits = n ? `${n} commit${n === 1 ? '' : 's'}` : 'commits'
      const full = `pushed ${commits} to ${repo.name}/${branch}`
      line = show(full, `pushed ${commits}`, full, `pushed ${commits} to ${repo.name}`)
      break
    }
    case 'PullRequestEvent': {
      const number = p.pull_request?.number ?? p.number
      const known = prs.get(number) ?? {}
      const pr = { ...known, ...p.pull_request }
      // The payload keeps the title from when the event happened; the list has
      // the current one, so a renamed title (e.g. one that named a private
      // repo) doesn't come back. For a PR the list lacks, only the owner's
      // line falls back to the payload's title.
      const ref = `${repo.name}#${number}`
      const withTitle = (verb, title) => (title ? `${verb} ${ref} — ${title}` : `${verb} ${ref}`)
      const lineFor = (verb, generic) => show(withTitle(verb, known.title ?? pr.title), generic, withTitle(verb, known.title), withTitle(verb))
      if (p.action === 'opened') {
        role = authorRole(known, by, config, paShas)
        line = lineFor('opened', 'opened a PR')
      } else if (p.action === 'merged' || (p.action === 'closed' && (pr.merged || known.mergedAt))) {
        // Newer event payloads say 'merged'; older ones 'closed' plus a flag.
        role = roleOf(by, config)
        line = lineFor('merged', 'merged a PR')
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
        line = show(withTitle(current ?? issue.title), 'created a task', withTitle(current), withTitle())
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

// Comments are read this far back: far enough for a hand-off, and the day
// boundary keeps the URL (and so its ETag) the same all day.
const COMMENT_DAYS = 30
// Compare links are only believed for the org's own repos: anyone can
// comment on a public repo, and the bot may quote what others wrote.
const COMPARE_OWNER = 'vanoorschot-dev'
const ANY_COMPARE_LINK = /https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/compare\//
// https://github.com/<owner>/<repo>/compare/<base>...<head owner>:[<repo>:]<branch>
// The base has no ".." (git refuses it in a branch name), so "..." can only
// match one way: a long run of dots can't make the match slow.
const COMPARE_LINK = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/compare\/[A-Za-z0-9_/-]+(?:\.[A-Za-z0-9_/-]+)*\.\.\.([A-Za-z0-9_.-]+):(?:[A-Za-z0-9_.-]+:)?([A-Za-z0-9_./-]+)/
// Comment bodies are only searched this far; a hand-off comment is far shorter.
const BODY_SEARCHED = 10000
const searchable = (body) => String(body ?? '').slice(0, BODY_SEARCHED)
// GitHub's closing keywords, with "#12", "owner/name#12" or an issue URL.
const CLOSES = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/|(?:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+))?#)(\d+)/gi

// "owner/name#12", lower case: how issues and pull requests are matched
// across repos.
export const itemKey = (fullName, number) => `${fullName.toLowerCase()}#${number}`

// The compare link in a bot comment, if it starts with the org's address,
// points to this repo and compares a branch of the bot (`botLogin`). A branch
// name can't end in a dot, so a full stop after the link is not part of it.
// A link the browser would rewrite (a "." or ".." segment, as in
// ".../compare/master...bot:b1/../../../stranger/evil") could lead anywhere,
// so it doesn't count: the link must be exactly what `new URL()` makes of it.
// The pattern allows no "%", so no encoded dots.
export function compareLinkIn(body, repo, botLogin) {
  const m = searchable(body).match(COMPARE_LINK)
  if (!m) return null
  const link = m[0].replace(/\.+$/, '')
  if (new URL(link).href !== link) return null
  const [, owner, name, headOwner, rawBranch] = m
  const sameRepo = owner.toLowerCase() === repo.owner.toLowerCase() && name.toLowerCase() === repo.name.toLowerCase()
  if (owner.toLowerCase() !== COMPARE_OWNER || !sameRepo || !sameLogin(headOwner, botLogin)) return null
  return { url: link, head: `${headOwner.toLowerCase()}:${rawBranch.replace(/\.+$/, '')}` }
}

// "owner:branch" of a pull request's head, the owner in lower case, as
// compareLinkIn gives it.
function headOf(pr) {
  const [headOwner, ...branch] = String(pr?.head?.label ?? '').split(':')
  return branch.length ? `${headOwner.toLowerCase()}:${branch.join(':')}` : null
}

// The issues a pull request body says it closes, as item keys.
export function closedBy(body, repo) {
  return [...String(body ?? '').matchAll(CLOSES)].map(([, urlOwner, urlName, refOwner, refName, number]) => {
    const owner = urlOwner ?? refOwner
    return itemKey(owner ? `${owner}/${urlName ?? refName}` : repo.fullName, number)
  })
}

const sameLogin = (login, who) => String(login ?? '').toLowerCase() === who.toLowerCase()
// The newest of some ISO times, or null.
export const newest = (times) => times.filter(Boolean).sort().at(-1) ?? null

// What one open issue or pull request's conversation says: when the label
// was last set, the bot's newest comment and its compare link, and when
// Sebastiaan last answered (a comment, or a review on a pull request).
//
// Events, comments and reviews come oldest first, so only their last page is
// read: it holds the newest ones. What isn't on it is unknown (null), not
// guessed from older pages: without a label time an item keeps waiting
// (since it was opened) and is never queued; without the bot's comment,
// Answer links to the item and there is no compare link.
async function readConversation(gh, base, owner, item, repo, config, now) {
  const since = `${new Date(now - COMMENT_DAYS * DAY).toISOString().slice(0, 10)}T00:00:00Z`
  const [events, comments, reviews] = await Promise.all([
    item.labelled ? gh.getNewest(`${base}/issues/${item.number}/events?per_page=100`, owner) : [],
    gh.getNewest(`${base}/issues/${item.number}/comments?since=${encodeURIComponent(since)}&per_page=100`, owner),
    item.kind === 'pr' ? gh.getNewest(`${base}/pulls/${item.number}/reviews?per_page=100`, owner) : []
  ])
  const byBot = comments.filter((c) => sameLogin(c.user?.login, config.assistantLogin))
  // Only the newest bot comment that has a compare link counts, also when
  // its link is no good: an older good link is not used then.
  const withCompare = byBot.filter((c) => ANY_COMPARE_LINK.test(searchable(c.body))).at(-1)
  return {
    ...item,
    labelAt: newest(events.filter((e) => e.event === 'labeled' && e.label?.name === config.waitingLabel).map((e) => e.created_at)),
    botCommentUrl: byBot.at(-1)?.html_url ?? null,
    compare: withCompare ? compareLinkIn(withCompare.body, repo, config.assistantLogin) : null,
    ownerAnsweredAt: newest([
      ...comments.filter((c) => sameLogin(c.user?.login, config.ownerLogin)).map((c) => c.created_at),
      ...reviews.filter((r) => sameLogin(r.user?.login, config.ownerLogin)).map((r) => r.submitted_at)
    ])
  }
}

// A pull request as a conversation item. `pr` is from the pull-request list
// (head and description); a labelled pull request older than that list only
// has its entry in the issues list, `issue`.
function pullItem(pr, issue, repo, config) {
  const from = pr ?? issue
  const head = headOf(pr)
  const author = from.user?.login
  return {
    kind: 'pr',
    number: from.number,
    title: from.title,
    url: from.html_url,
    createdAt: from.created_at,
    labelled: Boolean(issue),
    draft: Boolean(from.draft),
    head,
    closes: closedBy(pr?.body, repo),
    // Only the bot's and Sebastiaan's pull requests are joined to an issue:
    // anyone can open one on a public repo that says "Closes #12", also from
    // a branch of the bot's public fork, so the author decides, not the head.
    fromTeam: sameLogin(author, config.assistantLogin) || sameLogin(author, config.ownerLogin)
  }
}

// The open items that may wait on Sebastiaan: every open issue or pull
// request with the label, and every open pull request of the bot or
// Sebastiaan (it may close a labelled issue, here or in another repo).
// Someone else's pull request without the label is never shown, so its
// conversation is not read.
async function readConversations(gh, base, owner, repo, openPulls, config, now) {
  const labelled = await gh.get(`${base}/issues?state=open&labels=${encodeURIComponent(config.waitingLabel)}&per_page=100`, owner)
  const pullByNumber = new Map(openPulls.map((pr) => [pr.number, pr]))
  const labelledItem = (i) =>
    i.pull_request
      ? pullItem(pullByNumber.get(i.number), i, repo, config)
      : { kind: 'issue', number: i.number, title: i.title, url: i.html_url, createdAt: i.created_at, labelled: true, draft: false, head: null, closes: [], fromTeam: false }
  const items = [
    ...labelled.map(labelledItem),
    ...openPulls
      .filter((pr) => !labelled.some((i) => i.number === pr.number))
      .map((pr) => pullItem(pr, null, repo, config))
      .filter((pr) => pr.fromTeam)
  ]
  return Promise.all(items.map((item) => readConversation(gh, base, owner, item, repo, config, now)))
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

  const openPulls = pulls.filter((pr) => pr.state === 'open')

  const openTasks = [
    ...openPulls.map((pr) => ({ kind: 'pr', number: pr.number, title: pr.title, url: pr.html_url, by: authorRole(prs.get(pr.number), pr.user?.login, config, paShas) === 'assistant' ? config.assistantLogin : pr.user?.login, updatedAt: pr.updated_at, draft: Boolean(pr.draft) })),
    ...realIssues
      .filter((i) => i.state === 'open')
      .map((i) => ({ kind: 'issue', number: i.number, title: i.title, url: i.html_url, by: i.user?.login, updatedAt: i.updated_at, draft: false }))
  ].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  const conversations = await readConversations(gh, base, owner, repo, openPulls, config, now)

  const mergedPrs = pulls.filter((pr) => pr.merged_at && Date.parse(pr.merged_at) >= now - 7 * DAY)
  const closedIssues = realIssues.filter((i) => i.state === 'closed' && Date.parse(i.closed_at) >= now - 7 * DAY)

  const latestRun = runs.workflow_runs?.[0]
  return {
    repo,
    activity,
    openTasks,
    conversations,
    mergedPrs7d: mergedPrs.length,
    closedIssues7d: closedIssues.length,
    // Newest first: the collector takes the newest the public may see as its story.
    recentMerged: mergedPrs.sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at)),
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
