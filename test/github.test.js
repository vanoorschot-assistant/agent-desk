import { test } from 'node:test'
import assert from 'node:assert/strict'
import { closedBy, compareLinkIn, createGitHub, describeEvent, readRepo, readThread, roleOf } from '../src/github.js'
import { assertNoPrivateNames, buildFeed } from '../src/feed.js'
import { whatWaits } from '../src/waiting.js'
import { NOW, ago, repoResult, testConfig } from './helpers.js'

const cfg = testConfig({ githubTokens: { 'vanoorschot-dev': 'tok-org' } })
const BOT = cfg.assistantLogin
const priv = { fullName: 'vanoorschot-dev/link-pilot', owner: 'vanoorschot-dev', name: 'link-pilot', private: true }
const pub = { fullName: 'SebastiaanvanOorschot/HobbyHub', owner: 'SebastiaanvanOorschot', name: 'HobbyHub', private: false }

test('roles', () => {
  assert.equal(roleOf('vanoorschot-assistant', cfg), 'assistant')
  assert.equal(roleOf('vanoorschot-assistant', cfg, { review: true }), 'reviewer')
  assert.equal(roleOf('SebastiaanvanOorschot', cfg), 'me')
  assert.equal(roleOf('SebastiaanvanOorschot', cfg, { paCommit: true }), 'pa')
  assert.equal(roleOf('github-actions[bot]', cfg), 'builder')
  assert.equal(roleOf('sonarqubecloud[bot]', cfg), null)
  assert.equal(roleOf('stranger', cfg), null)
  assert.equal(roleOf(undefined, cfg), null)
})

test('events become lines, hidden for private repos', () => {
  const ev = (type, payload, login = 'vanoorschot-assistant') => ({ type, payload, actor: { login }, created_at: ago(5) })
  const push = describeEvent(ev('PushEvent', { size: 3, ref: 'refs/heads/fix', head: 'h1' }), priv, cfg, new Set())
  assert.equal(push.text, 'pushed 3 commits to link-pilot/fix')
  assert.equal(push.publicText, 'pushed 3 commits · private repo')
  assert.equal(push.role, 'assistant')

  const paPush = describeEvent(ev('PushEvent', { size: 1, ref: 'refs/heads/x', head: 'pa1' }, 'SebastiaanvanOorschot'), pub, cfg, new Set(['pa1']))
  assert.equal(paPush.role, 'pa')
  assert.equal(paPush.publicText, 'pushed 1 commit to HobbyHub/x')
  assert.equal(paPush.publicPlain, 'pushed 1 commit to HobbyHub')
  assert.equal(push.publicPlain, 'pushed 3 commits · private repo')

  const opened = describeEvent(ev('PullRequestEvent', { action: 'opened', pull_request: { number: 2, title: 'Agent desk', head: { sha: 'z' } } }, 'SebastiaanvanOorschot'), pub, cfg, new Set())
  assert.equal(opened.text, 'opened HobbyHub#2 — Agent desk')
  assert.equal(opened.publicPlain, 'opened HobbyHub#2')
  assert.equal(opened.role, 'me')

  const merged = describeEvent(ev('PullRequestEvent', { action: 'closed', pull_request: { number: 7, merged: true, title: 'T' } }, 'SebastiaanvanOorschot'), priv, cfg, new Set())
  assert.equal(merged.publicText, 'merged a PR · private repo')
  assert.equal(describeEvent(ev('PullRequestEvent', { action: 'closed', pull_request: { merged: false } }), priv, cfg, new Set()), null)
  // the trimmed payload: no title, action 'merged'; the PR list fills in
  const prs = new Map([[11, { title: 'From the list', mergedAt: ago(1) }], [12, { title: 'Fork PR', headOwner: 'vanoorschot-assistant' }], [13, { title: 'PA PR', byPa: true }]])
  const trimmed = describeEvent(ev('PullRequestEvent', { action: 'merged', number: 11, pull_request: { number: 11 } }, 'SebastiaanvanOorschot'), pub, cfg, new Set(), prs)
  assert.equal(trimmed.text, 'merged HobbyHub#11 — From the list')
  assert.equal(describeEvent(ev('PullRequestEvent', { action: 'opened', number: 12 }, 'SebastiaanvanOorschot'), pub, cfg, new Set(), prs).role, 'assistant')
  assert.equal(describeEvent(ev('PullRequestEvent', { action: 'opened', number: 13 }, 'SebastiaanvanOorschot'), pub, cfg, new Set(), prs).role, 'pa')
  assert.equal(describeEvent(ev('PullRequestEvent', { action: 'opened', number: 14 }, 'SebastiaanvanOorschot'), pub, cfg, new Set(), prs).text, 'opened HobbyHub#14')

  const approved = describeEvent(ev('PullRequestReviewEvent', { review: { state: 'APPROVED' }, pull_request: { number: 7 } }), priv, cfg, new Set())
  assert.equal(approved.role, 'reviewer')
  assert.equal(approved.text, 'approved link-pilot#7')
  const changes = describeEvent(ev('PullRequestReviewEvent', { review: { state: 'changes_requested' }, pull_request: { number: 7 } }), priv, cfg, new Set())
  assert.equal(changes.text, 'asked for changes on link-pilot#7')
  const commented = describeEvent(ev('PullRequestReviewEvent', { review: { state: 'commented' }, pull_request: { number: 7 } }), priv, cfg, new Set())
  assert.equal(commented.text, 'reviewed link-pilot#7')

  assert.equal(describeEvent(ev('IssuesEvent', { action: 'opened', issue: { number: 3, title: 'Do it' } }), priv, cfg, new Set()).text, 'created link-pilot#3 — Do it')
  assert.equal(describeEvent(ev('IssuesEvent', { action: 'closed', issue: { number: 3 } }), priv, cfg, new Set()).publicText, 'closed a task · private repo')
  assert.equal(describeEvent(ev('IssuesEvent', { action: 'labeled', issue: { number: 3 } }), priv, cfg, new Set()), null)
  assert.equal(describeEvent(ev('IssueCommentEvent', { issue: { number: 3 } }), priv, cfg, new Set()).text, 'commented on link-pilot#3')
  assert.equal(describeEvent(ev('WatchEvent', {}), pub, cfg, new Set()), null)
  assert.equal(describeEvent(ev('IssueCommentEvent', { issue: { number: 3 } }, 'stranger'), pub, cfg, new Set()), null)
})

test('a pull request line shows the current title; the payload title only to the owner', () => {
  const ev = (payload) => ({ type: 'PullRequestEvent', payload, actor: { login: 'SebastiaanvanOorschot' }, created_at: ago(5) })
  const prs = new Map([[4, { title: 'Example title' }]])
  const renamed = describeEvent(ev({ action: 'opened', pull_request: { number: 4, title: 'Example title (assistant#901)' } }), pub, cfg, new Set(), prs)
  assert.equal(renamed.publicText, 'opened HobbyHub#4 — Example title')
  assert.equal(renamed.text, 'opened HobbyHub#4 — Example title')
  const unknown = describeEvent(ev({ action: 'opened', pull_request: { number: 5, title: 'Only in the payload' } }), pub, cfg, new Set(), prs)
  assert.equal(unknown.text, 'opened HobbyHub#5 — Only in the payload')
  assert.equal(unknown.publicText, 'opened HobbyHub#5')
})

test('an opened issue shows the current title; the payload title only to the owner', () => {
  const ev = (issue) => ({ type: 'IssuesEvent', payload: { action: 'opened', issue }, actor: { login: 'SebastiaanvanOorschot' }, created_at: ago(5) })
  const issueTitles = new Map([[8, 'Follow-up']])
  const renamed = describeEvent(ev({ number: 8, title: 'Follow-up (assistant#901)' }), pub, cfg, new Set(), new Map(), issueTitles)
  assert.equal(renamed.publicText, 'created HobbyHub#8 — Follow-up')
  assert.equal(renamed.text, 'created HobbyHub#8 — Follow-up')
  const unknown = describeEvent(ev({ number: 6, title: 'Follow-up (assistant#901)' }), pub, cfg, new Set(), new Map(), issueTitles)
  assert.equal(unknown.publicText, 'created HobbyHub#6')
  assert.equal(unknown.text, 'created HobbyHub#6 — Follow-up (assistant#901)')
  assert.equal(describeEvent(ev({ number: 7 }), pub, cfg, new Set()).text, 'created HobbyHub#7')
})

test('a renamed pull request or issue no longer stops the public feed', async () => {
  const base = '/repos/SebastiaanvanOorschot/HobbyHub'
  const gh = fakeGh([
    [`${base}/events`, [
      { type: 'PullRequestEvent', payload: { action: 'opened', pull_request: { number: 4, title: 'Example title (assistant#901)' } }, actor: { login: 'vanoorschot-assistant' }, created_at: ago(5) },
      { type: 'IssuesEvent', payload: { action: 'opened', issue: { number: 8, title: 'Follow-up (assistant#901)' } }, actor: { login: 'SebastiaanvanOorschot' }, created_at: ago(6) },
      { type: 'IssuesEvent', payload: { action: 'opened', issue: { number: 6, title: 'Older (assistant#901)' } }, actor: { login: 'SebastiaanvanOorschot' }, created_at: ago(7) }
    ]],
    [`${base}/pulls`, [{ number: 4, state: 'closed', title: 'Example title', user: { login: 'vanoorschot-assistant' } }]],
    [`${base}/issues`, [{ number: 8, state: 'closed', closed_at: ago(3), title: 'Follow-up' }, { number: 4, pull_request: {}, state: 'closed', title: 'Example title' }]],
    [`${base}/`, []],
    [base, { private: false }]
  ])
  const pubResult = await readRepo(gh, 'SebastiaanvanOorschot/HobbyHub', cfg, NOW)
  const snapshot = { repos: [pubResult, repoResult({ fullName: 'vanoorschot-dev/assistant', private: true })] }
  const feed = buildFeed('public', { snapshot, usage: null, health: null, now: NOW })
  assert.doesNotThrow(() => assertNoPrivateNames(feed, snapshot))
  assert.deepEqual(feed.activity.map((a) => a.text), ['opened HobbyHub#4 — Example title', 'created HobbyHub#8 — Follow-up', 'created HobbyHub#6'])
})

test('a pull request missing from the list: its old payload title only in the owner feed', async () => {
  const base = '/repos/SebastiaanvanOorschot/HobbyHub'
  const gh = fakeGh([
    [`${base}/events`, [{ type: 'PullRequestEvent', payload: { action: 'opened', pull_request: { number: 14, title: 'Old title (assistant#901)' } }, actor: { login: 'vanoorschot-assistant' }, created_at: ago(5) }]],
    [`${base}/`, []],
    [base, { private: false }]
  ])
  const pubResult = await readRepo(gh, 'SebastiaanvanOorschot/HobbyHub', cfg, NOW)
  const snapshot = { repos: [pubResult, repoResult({ fullName: 'vanoorschot-dev/assistant', private: true })] }
  const pubFeed = buildFeed('public', { snapshot, usage: null, health: null, now: NOW })
  assert.doesNotThrow(() => assertNoPrivateNames(pubFeed, snapshot))
  assert.equal(pubFeed.activity[0].text, 'opened HobbyHub#14')
  assert.equal(buildFeed('owner', { snapshot, usage: null, health: null, now: NOW }).activity[0].text, 'opened HobbyHub#14 — Old title (assistant#901)')
})

test('the client sends the owner token and reuses answers on 304', async () => {
  const calls = []
  const fetchImpl = async (url, { headers }) => {
    calls.push(headers)
    if (headers['If-None-Match']) return { status: 304, ok: false }
    return { status: 200, ok: true, json: async () => ({ n: 1 }), headers: { get: () => '"e1"' } }
  }
  const gh = createGitHub(cfg, { fetchImpl })
  assert.deepEqual(await gh.get('/repos/vanoorschot-dev/x', 'vanoorschot-dev'), { n: 1 })
  assert.deepEqual(await gh.get('/repos/vanoorschot-dev/x', 'vanoorschot-dev'), { n: 1 })
  assert.equal(calls[0].Authorization, 'Bearer tok-org')
  assert.equal(calls[1]['If-None-Match'], '"e1"')
  const noToken = createGitHub(cfg, { fetchImpl: async () => ({ ok: false, status: 403 }) })
  await assert.rejects(noToken.get('/x', 'other'), /403/)
})

// Answers by path prefix; the first match wins. The real getNewest reads the
// last page; here every list has one page.
function fakeGh(routes) {
  const get = async (path) => {
    for (const [prefix, data] of routes) if (path.startsWith(prefix)) return typeof data === 'function' ? data(path) : data
    throw new Error(`unexpected ${path}`)
  }
  return { get, getNewest: get }
}

test('reads a private repo: tasks, merged work, PA commits, the runner', async () => {
  const base = '/repos/vanoorschot-dev/link-pilot'
  const gh = fakeGh([
    [`${base}/pulls/907/commits`, [{ commit: { author: { email: 'noreply@anthropic.com' } } }]],
    [`${base}/pulls/906/commits`, () => { throw new Error('nope') }],
    [`${base}/issues?state=open&labels=needs-sebastiaan`, [
      { number: 905, title: 'Question', html_url: 'u905', created_at: ago(300), labels: [{ name: 'needs-sebastiaan' }] }
    ]],
    [`${base}/issues/905/events`, [
      { event: 'labeled', label: { name: 'needs-sebastiaan' }, created_at: ago(200) },
      { event: 'labeled', label: { name: 'other' }, created_at: ago(30) },
      { event: 'labeled', label: { name: 'needs-sebastiaan' }, created_at: ago(40) }
    ]],
    [`${base}/issues/905/comments`, [
      { user: { login: 'vanoorschot-assistant' }, body: 'Ready: https://github.com/vanoorschot-dev/link-pilot/compare/master...vanoorschot-assistant:link-pilot:fix-it.', html_url: 'c1', created_at: ago(45) },
      { user: { login: 'SebastiaanvanOorschot' }, body: 'ok', html_url: 'c2', created_at: ago(20) },
      { user: { login: 'vanoorschot-assistant' }, body: 'Started.', html_url: 'c3', created_at: ago(10) }
    ]],
    [`${base}/issues/`, []],
    [`${base}/pulls/909/reviews`, [{ user: { login: 'SebastiaanvanOorschot' }, submitted_at: ago(15) }, { user: { login: 'vanoorschot-assistant' }, submitted_at: ago(5) }]],
    [`${base}/pulls/`, () => []],
    [`${base}/events`, [{ type: 'PushEvent', payload: { size: 1, ref: 'refs/heads/a', head: 'pa1' }, actor: { login: 'SebastiaanvanOorschot' }, created_at: ago(3) }]],
    [`${base}/pulls`, [
      { number: 909, state: 'open', title: 'Open one', html_url: 'u909', user: { login: 'vanoorschot-assistant' }, created_at: ago(50), updated_at: ago(2), draft: false, labels: [], body: 'Closes #905', head: { label: 'Vanoorschot-Assistant:fix-it' } },
      { number: 908, state: 'closed', merged_at: ago(60), title: 'Merged', user: { login: 'SebastiaanvanOorschot' } },
      { number: 907, state: 'open', title: 'PA work', html_url: 'u907', user: { login: 'SebastiaanvanOorschot' }, updated_at: ago(1), draft: true, labels: [], head: { sha: 'q', repo: { owner: { login: 'vanoorschot-dev' } } } },
      { number: 906, state: 'open', title: 'Broken lookup', html_url: 'u906', user: { login: 'SebastiaanvanOorschot' }, updated_at: ago(500), draft: true, labels: [], head: { sha: 'r', repo: { owner: { login: 'vanoorschot-dev' } } } },
      { number: 901, state: 'closed', merged_at: ago(60 * 24 * 30), title: 'Old' }
    ]],
    [`${base}/issues`, [
      { number: 905, state: 'open', title: 'Question', html_url: 'u905', user: { login: 'vanoorschot-assistant' }, updated_at: ago(10), labels: [{ name: 'needs-sebastiaan' }] },
      { number: 904, state: 'closed', closed_at: ago(100), title: 'Done' },
      { number: 909, pull_request: {}, state: 'open' }
    ]],
    [`${base}/commits`, [{ sha: 'pa1', commit: { author: { email: 'noreply@anthropic.com', date: ago(3) } } }, { sha: 'x', commit: { author: { email: 'me@x' } } }]],
    [`${base}/actions/runs`, { workflow_runs: [{ status: 'in_progress', updated_at: ago(1) }] }],
    [base, { private: true }]
  ])
  const r = await readRepo(gh, 'vanoorschot-dev/link-pilot', cfg, NOW)
  assert.equal(r.repo.private, true)
  assert.equal(r.activity[0].role, 'pa')
  assert.deepEqual(r.openTasks.map((t) => [t.kind, t.number]), [['pr', 907], ['pr', 909], ['issue', 905], ['pr', 906]])
  const conv = (n) => r.conversations.find((c) => c.number === n)
  assert.deepEqual(r.conversations.map((c) => [c.kind, c.number, c.labelled]), [['issue', 905, true], ['pr', 909, false], ['pr', 907, false], ['pr', 906, false]])
  assert.deepEqual(conv(905), {
    kind: 'issue',
    number: 905,
    title: 'Question',
    url: 'u905',
    createdAt: ago(300),
    draft: false,
    labelled: true,
    head: null,
    closes: [],
    // the newest time this label was set, not another label
    labelAt: ago(40),
    botCommentUrl: 'c3',
    // from the newest bot comment that has one; the full stop is not part of the branch
    compare: { url: 'https://github.com/vanoorschot-dev/link-pilot/compare/master...vanoorschot-assistant:link-pilot:fix-it', head: 'vanoorschot-assistant:fix-it' },
    ownerAnsweredAt: ago(20),
    fromTeam: false
  })
  assert.equal(conv(909).head, 'vanoorschot-assistant:fix-it')
  assert.equal(conv(909).fromTeam, true)
  // Sebastiaan's own pull request, from the org's repo
  assert.equal(conv(907).fromTeam, true)
  assert.deepEqual(conv(909).closes, ['vanoorschot-dev/link-pilot#905'])
  assert.equal(conv(909).ownerAnsweredAt, ago(15))
  assert.equal(conv(909).labelAt, null)
  assert.equal(conv(907).draft, true)
  assert.equal(r.prs.get(907).byPa, true)
  assert.equal(r.prs.get(906).byPa, false)
  assert.equal(r.mergedPrs7d, 1)
  assert.equal(r.closedIssues7d, 1)
  assert.deepEqual(r.recentMerged.map((pr) => pr.number), [908])
  assert.equal(r.paLastAt, ago(3))
  assert.deepEqual(r.builder, { running: true, lastRunAt: ago(1) })
})

test('a compare link counts only from the org and for the same repo', () => {
  const assistant = { fullName: 'vanoorschot-dev/assistant', owner: 'vanoorschot-dev', name: 'assistant', private: true }
  const good = 'See https://github.com/vanoorschot-dev/assistant/compare/master...vanoorschot-assistant:assistant:example-branch'
  assert.deepEqual(compareLinkIn(good, assistant, BOT), { url: good.slice(4), head: 'vanoorschot-assistant:example-branch' })
  // a stranger's fork, another repo of the org, plain http, no link at all
  assert.equal(compareLinkIn('https://github.com/stranger/assistant/compare/master...stranger:assistant:evil', assistant, BOT), null)
  assert.equal(compareLinkIn('https://github.com/vanoorschot-dev/webserver/compare/main...vanoorschot-assistant:webserver:x', assistant, BOT), null)
  assert.equal(compareLinkIn('http://github.com/vanoorschot-dev/assistant/compare/master...vanoorschot-assistant:assistant:x', assistant, BOT), null)
  assert.equal(compareLinkIn(null, assistant, BOT), null)
  // the short head form owner:branch, and a branch with a slash
  assert.equal(compareLinkIn('https://github.com/vanoorschot-dev/assistant/compare/master...vanoorschot-assistant:b1', assistant, BOT).head, 'vanoorschot-assistant:b1')
  assert.equal(compareLinkIn('https://github.com/vanoorschot-dev/assistant/compare/master...vanoorschot-assistant:assistant:feat/x', assistant, BOT).head, 'vanoorschot-assistant:feat/x')
})

test('a compare link with "." or ".." segments does not count: it could lead anywhere', () => {
  const assistant = { fullName: 'vanoorschot-dev/assistant', owner: 'vanoorschot-dev', name: 'assistant', private: true }
  // a browser makes these https://github.com/stranger/evil/pull/1 and https://github.com/stranger/x/compare/...
  assert.equal(compareLinkIn('https://github.com/vanoorschot-dev/assistant/compare/master...vanoorschot-assistant:assistant:b1/../../../../stranger/evil/pull/1', assistant, BOT), null)
  assert.equal(compareLinkIn('https://github.com/vanoorschot-dev/assistant/compare/../../../stranger/x/compare/master...stranger:x:y', assistant, BOT), null)
  assert.equal(compareLinkIn('https://github.com/vanoorschot-dev/assistant/compare/master...vanoorschot-assistant:assistant:b1/./x', assistant, BOT), null)
  // percent-encoded dots end the link before them; what is left is the plain branch
  assert.equal(compareLinkIn('https://github.com/vanoorschot-dev/assistant/compare/master...vanoorschot-assistant:assistant:b1/%2e%2e/%2e%2e/x', assistant, BOT).url, 'https://github.com/vanoorschot-dev/assistant/compare/master...vanoorschot-assistant:assistant:b1/')
})

test('getNewest reads the last page of a list through the Link header', async () => {
  const seen = []
  const page = (data, link = null) => ({ status: 200, ok: true, json: async () => data, headers: { get: (h) => ({ link, etag: null })[h] ?? null } })
  const fetchImpl = async (url) => {
    seen.push(url)
    if (url.endsWith('page=3')) return page([{ n: 3 }])
    return page([{ n: 1 }], '<https://api.github.com/repos/o/r/issues/1/events?per_page=100&page=2>; rel="next", <https://api.github.com/repos/o/r/issues/1/events?per_page=100&page=3>; rel="last"')
  }
  const gh = createGitHub(cfg, { fetchImpl })
  assert.deepEqual(await gh.getNewest('/repos/o/r/issues/1/events?per_page=100', 'o'), [{ n: 3 }])
  assert.deepEqual(seen, ['https://api.github.com/repos/o/r/issues/1/events?per_page=100', 'https://api.github.com/repos/o/r/issues/1/events?per_page=100&page=3'])
  // one page: no Link header, the first answer is the newest
  const single = createGitHub(cfg, { fetchImpl: async () => page([{ n: 1 }]) })
  assert.deepEqual(await single.getNewest('/repos/o/r/issues/2/events', 'o'), [{ n: 1 }])
  // a Link to another host is not followed
  const elsewhere = createGitHub(cfg, { fetchImpl: async () => page([{ n: 1 }], '<https://evil.test/x?page=9>; rel="last"') })
  assert.deepEqual(await elsewhere.getNewest('/repos/o/r/issues/3/events', 'o'), [{ n: 1 }])
})

// One labelled issue #905 and one open pull request in link-pilot, with these
// comments and events, as readRepo reads them.
// `alsoLabelled`: more entries of the labelled list; `calls` collects every
// path read.
async function readOneIssue({ comments = [], events = [], pulls = [], alsoLabelled = [], calls = [] }) {
  const base = '/repos/vanoorschot-dev/link-pilot'
  const gh = fakeGh([
    [`${base}/issues?state=open&labels=needs-sebastiaan`, [{ number: 905, title: 'Q', html_url: 'u905', created_at: ago(300) }, ...alsoLabelled]],
    [`${base}/issues/905/events`, events],
    [`${base}/issues/905/comments`, comments],
    [`${base}/issues/`, []],
    [`${base}/pulls/`, []],
    [`${base}/pulls`, pulls],
    [`${base}/actions/runs`, { workflow_runs: [] }],
    [`${base}/`, []],
    [base, { private: true }]
  ])
  const logged = (read) => (path, owner) => {
    calls.push(path)
    return read(path, owner)
  }
  return readRepo({ get: logged(gh.get), getNewest: logged(gh.getNewest) }, 'vanoorschot-dev/link-pilot', cfg, NOW)
}
const goodLink = 'https://github.com/vanoorschot-dev/link-pilot/compare/master...vanoorschot-assistant:link-pilot:b1'

test('a good compare link in a comment by someone other than the bot is ignored', async () => {
  const r = await readOneIssue({ comments: [{ user: { login: 'stranger' }, body: goodLink, html_url: 'cx', created_at: ago(5) }] })
  assert.equal(r.conversations[0].compare, null)
  assert.equal(r.conversations[0].botCommentUrl, null)
})

test("the bot's newest comment with a compare link wins, also when its link is no good", async () => {
  const r = await readOneIssue({
    comments: [
      { user: { login: 'vanoorschot-assistant' }, body: goodLink, html_url: 'c1', created_at: ago(50) },
      { user: { login: 'vanoorschot-assistant' }, body: 'https://github.com/vanoorschot-dev/webserver/compare/main...vanoorschot-assistant:webserver:b2', html_url: 'c2', created_at: ago(10) }
    ]
  })
  assert.equal(r.conversations[0].compare, null)
  assert.equal(r.conversations[0].botCommentUrl, 'c2')
})

test('a label event not on the last page of events leaves the label time unknown', async () => {
  // The fake's getNewest gives only the last page: other events, no label.
  const r = await readOneIssue({ events: [{ event: 'assigned', created_at: ago(3) }], comments: [{ user: { login: 'SebastiaanvanOorschot' }, created_at: ago(2) }] })
  assert.equal(r.conversations[0].labelAt, null)
  assert.equal(r.conversations[0].ownerAnsweredAt, ago(2))
})

// An open pull request in link-pilot that says it closes #905.
const openPr = (number, login, headOwner) => ({ number, state: 'open', title: 'T', html_url: `u${number}`, created_at: ago(9), updated_at: ago(9), draft: false, body: 'Closes #905', user: { login }, head: { label: `${headOwner}:b1`, sha: `s${number}`, repo: { owner: { login: headOwner } } } })
const asLabelled = (pr) => ({ number: pr.number, title: pr.title, html_url: pr.html_url, created_at: pr.created_at, pull_request: {} })

test("the author decides whose pull request it is, not the head branch", async () => {
  // Anyone can open a pull request from a branch of the bot's public fork.
  const fromBotFork = openPr(911, 'stranger', 'vanoorschot-assistant')
  const r = await readOneIssue({
    pulls: [fromBotFork, openPr(912, 'vanoorschot-assistant', 'vanoorschot-assistant'), openPr(913, 'SebastiaanvanOorschot', 'vanoorschot-dev')],
    alsoLabelled: [asLabelled(fromBotFork)]
  })
  const team = Object.fromEntries(r.conversations.filter((c) => c.kind === 'pr').map((c) => [c.number, c.fromTeam]))
  assert.deepEqual(team, { 911: false, 912: true, 913: true })
})

test("a stranger's pull request from the bot's fork does not take over the issue's line", async () => {
  const r = await readOneIssue({
    comments: [{ user: { login: 'vanoorschot-assistant' }, body: `Ready: ${goodLink}`, html_url: 'c1', created_at: ago(20) }],
    events: [{ event: 'labeled', label: { name: 'needs-sebastiaan' }, created_at: ago(30) }],
    pulls: [openPr(911, 'stranger', 'vanoorschot-assistant')]
  })
  const { lines } = whatWaits([r])
  assert.deepEqual(lines.map((l) => [l.action, l.item.number]), [['open-pr', 905]])
})

test("an unlabelled pull request by someone else is not read further", async () => {
  const calls = []
  const r = await readOneIssue({ pulls: [openPr(911, 'stranger', 'stranger'), openPr(912, 'vanoorschot-assistant', 'vanoorschot-assistant')], calls })
  assert.deepEqual(r.conversations.map((c) => c.number), [905, 912])
  assert.equal(calls.some((p) => /\/(pulls|issues)\/911\//.test(p)), false)
  assert.ok(calls.some((p) => p.includes('/pulls/912/reviews')))
})

test('a compare link must compare a branch of the bot', () => {
  const assistant = { fullName: 'vanoorschot-dev/assistant', owner: 'vanoorschot-dev', name: 'assistant', private: true }
  assert.equal(compareLinkIn('https://github.com/vanoorschot-dev/assistant/compare/master...stranger:assistant:x', assistant, BOT), null)
  assert.equal(compareLinkIn('https://github.com/vanoorschot-dev/assistant/compare/master...Vanoorschot-Assistant:assistant:x', assistant, BOT).head, 'vanoorschot-assistant:x')
})

test('a long run of dots does not make the compare link search slow', () => {
  const assistant = { fullName: 'vanoorschot-dev/assistant', owner: 'vanoorschot-dev', name: 'assistant', private: true }
  const body = `https://github.com/vanoorschot-dev/assistant/compare/${'.'.repeat(60000)}`
  const start = performance.now()
  assert.equal(compareLinkIn(body, assistant, BOT), null)
  assert.ok(performance.now() - start < 100)
})

test('a pull request body names the issues it closes', () => {
  const desk = { fullName: 'vanoorschot-dev/agent-desk', owner: 'vanoorschot-dev', name: 'agent-desk' }
  const body = 'Closes vanoorschot-dev/assistant#901. Fixes #3, resolved: https://github.com/SebastiaanvanOorschot/HobbyHub/issues/7\nSee #9'
  assert.deepEqual(closedBy(body, desk), ['vanoorschot-dev/assistant#901', 'vanoorschot-dev/agent-desk#3', 'sebastiaanvanoorschot/hobbyhub#7'])
  assert.deepEqual(closedBy(null, desk), [])
})

test('a public repo has no builder', async () => {
  const base = '/repos/SebastiaanvanOorschot/HobbyHub'
  const gh = fakeGh([[`${base}/`, []], [base, { private: false }]])
  const r = await readRepo(gh, 'SebastiaanvanOorschot/HobbyHub', cfg, NOW)
  assert.equal(r.builder, null)
  assert.deepEqual(r.recentMerged, [])
})

test('a merged pull request becomes a short conversation', async () => {
  const gh = fakeGh([
    ['/repos/vanoorschot-dev/link-pilot/pulls/8/reviews', [
      { state: 'CHANGES_REQUESTED', body: 'Fix step 3\nmore', submitted_at: ago(50), user: { login: 'vanoorschot-assistant' } },
      { state: 'APPROVED', body: '', submitted_at: ago(40), user: { login: 'vanoorschot-assistant' } },
      { state: 'PENDING', user: { login: 'vanoorschot-assistant' } }
    ]],
    ['/repos/vanoorschot-dev/link-pilot/issues/8/comments', [{ body: 'x'.repeat(300), created_at: ago(45), user: { login: 'SebastiaanvanOorschot' } }, { body: 'hi', created_at: ago(44), user: { login: 'stranger' } }]]
  ])
  const pr = { number: 8, title: 'Firewall check', html_url: 'u8', created_at: ago(70), merged_at: ago(30), user: { login: 'SebastiaanvanOorschot' }, head: { sha: 'pa1' }, merged_by: { login: 'SebastiaanvanOorschot' } }
  const t = await readThread(gh, priv, pr, cfg, new Set(['pa1']))
  assert.deepEqual(t.messages.map((m) => m.role), ['pa', 'reviewer', 'me', 'reviewer', 'me'])
  assert.equal(t.messages[1].text, 'Fix step 3')
  assert.equal(t.messages[3].text, 'Approves.')
  assert.ok(t.messages[2].text.length <= 160)
  assert.equal(t.messages.at(-1).generic, 'Merges. Nothing ships without this step.')
})
