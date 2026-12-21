import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGitHub, describeEvent, readRepo, readThread, roleOf } from '../src/github.js'
import { assertNoPrivateNames, buildFeed } from '../src/feed.js'
import { NOW, ago, repoResult, testConfig } from './helpers.js'

const cfg = testConfig({ githubTokens: { 'vanoorschot-dev': 'tok-org' } })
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

  const opened = describeEvent(ev('PullRequestEvent', { action: 'opened', pull_request: { number: 2, title: 'Agent desk', head: { sha: 'z' } } }, 'SebastiaanvanOorschot'), pub, cfg, new Set())
  assert.equal(opened.text, 'opened HobbyHub#2 — Agent desk')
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

test('a pull request line shows the current title, the payload title only when the list lacks the PR', () => {
  const ev = (payload) => ({ type: 'PullRequestEvent', payload, actor: { login: 'SebastiaanvanOorschot' }, created_at: ago(5) })
  const prs = new Map([[4, { title: 'Desk: plain words' }]])
  const renamed = describeEvent(ev({ action: 'opened', pull_request: { number: 4, title: 'Desk: plain words (assistant#51)' } }), pub, cfg, new Set(), prs)
  assert.equal(renamed.publicText, 'opened HobbyHub#4 — Desk: plain words')
  assert.equal(renamed.text, 'opened HobbyHub#4 — Desk: plain words')
  const unknown = describeEvent(ev({ action: 'opened', pull_request: { number: 5, title: 'Only in the payload' } }), pub, cfg, new Set(), prs)
  assert.equal(unknown.publicText, 'opened HobbyHub#5 — Only in the payload')
})

test('an opened issue shows the current title; the payload title only to the owner', () => {
  const ev = (issue) => ({ type: 'IssuesEvent', payload: { action: 'opened', issue }, actor: { login: 'SebastiaanvanOorschot' }, created_at: ago(5) })
  const issueTitles = new Map([[8, 'Follow-up']])
  const renamed = describeEvent(ev({ number: 8, title: 'Follow-up (assistant#51)' }), pub, cfg, new Set(), new Map(), issueTitles)
  assert.equal(renamed.publicText, 'created HobbyHub#8 — Follow-up')
  assert.equal(renamed.text, 'created HobbyHub#8 — Follow-up')
  const unknown = describeEvent(ev({ number: 6, title: 'Follow-up (assistant#51)' }), pub, cfg, new Set(), new Map(), issueTitles)
  assert.equal(unknown.publicText, 'created HobbyHub#6')
  assert.equal(unknown.text, 'created HobbyHub#6 — Follow-up (assistant#51)')
  assert.equal(describeEvent(ev({ number: 7 }), pub, cfg, new Set()).text, 'created HobbyHub#7')
})

test('a renamed pull request or issue no longer stops the public feed', async () => {
  const base = '/repos/SebastiaanvanOorschot/HobbyHub'
  const gh = fakeGh([
    [`${base}/events`, [
      { type: 'PullRequestEvent', payload: { action: 'opened', pull_request: { number: 4, title: 'Desk: plain words (assistant#51)' } }, actor: { login: 'vanoorschot-assistant' }, created_at: ago(5) },
      { type: 'IssuesEvent', payload: { action: 'opened', issue: { number: 8, title: 'Follow-up (assistant#51)' } }, actor: { login: 'SebastiaanvanOorschot' }, created_at: ago(6) },
      { type: 'IssuesEvent', payload: { action: 'opened', issue: { number: 6, title: 'Older (assistant#51)' } }, actor: { login: 'SebastiaanvanOorschot' }, created_at: ago(7) }
    ]],
    [`${base}/pulls`, [{ number: 4, state: 'closed', title: 'Desk: plain words', user: { login: 'vanoorschot-assistant' } }]],
    [`${base}/issues`, [{ number: 8, state: 'closed', closed_at: ago(3), title: 'Follow-up' }, { number: 4, pull_request: {}, state: 'closed', title: 'Desk: plain words' }]],
    [`${base}/`, []],
    [base, { private: false }]
  ])
  const pubResult = await readRepo(gh, 'SebastiaanvanOorschot/HobbyHub', cfg, NOW)
  const snapshot = { repos: [pubResult, repoResult({ fullName: 'vanoorschot-dev/assistant', private: true })] }
  const feed = buildFeed('public', { snapshot, usage: null, health: null, now: NOW })
  assert.doesNotThrow(() => assertNoPrivateNames(feed, snapshot))
  assert.deepEqual(feed.activity.map((a) => a.text), ['opened HobbyHub#4 — Desk: plain words', 'created HobbyHub#8 — Follow-up', 'created HobbyHub#6'])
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

function fakeGh(routes) {
  return { get: async (path) => {
    for (const [prefix, data] of routes) if (path.startsWith(prefix)) return typeof data === 'function' ? data(path) : data
    throw new Error(`unexpected ${path}`)
  } }
}

test('reads a private repo: tasks, merged work, PA commits, the runner', async () => {
  const base = '/repos/vanoorschot-dev/link-pilot'
  const gh = fakeGh([
    [`${base}/pulls/7/commits`, [{ commit: { author: { email: 'noreply@anthropic.com' } } }]],
    [`${base}/pulls/6/commits`, () => { throw new Error('nope') }],
    [`${base}/events`, [{ type: 'PushEvent', payload: { size: 1, ref: 'refs/heads/a', head: 'pa1' }, actor: { login: 'SebastiaanvanOorschot' }, created_at: ago(3) }]],
    [`${base}/pulls`, [
      { number: 9, state: 'open', title: 'Open one', html_url: 'u9', user: { login: 'vanoorschot-assistant' }, updated_at: ago(2), draft: false, labels: [] },
      { number: 8, state: 'closed', merged_at: ago(60), title: 'Merged', user: { login: 'SebastiaanvanOorschot' } },
      { number: 7, state: 'open', title: 'PA work', html_url: 'u7', user: { login: 'SebastiaanvanOorschot' }, updated_at: ago(1), draft: true, labels: [], head: { sha: 'q', repo: { owner: { login: 'vanoorschot-dev' } } } },
      { number: 6, state: 'open', title: 'Broken lookup', html_url: 'u6', user: { login: 'SebastiaanvanOorschot' }, updated_at: ago(500), draft: true, labels: [], head: { sha: 'r', repo: { owner: { login: 'vanoorschot-dev' } } } },
      { number: 1, state: 'closed', merged_at: ago(60 * 24 * 30), title: 'Old' }
    ]],
    [`${base}/issues`, [
      { number: 5, state: 'open', title: 'Question', html_url: 'u5', user: { login: 'vanoorschot-assistant' }, updated_at: ago(10), labels: [{ name: 'needs-sebastiaan' }] },
      { number: 4, state: 'closed', closed_at: ago(100), title: 'Done' },
      { number: 9, pull_request: {}, state: 'open' }
    ]],
    [`${base}/commits`, [{ sha: 'pa1', commit: { author: { email: 'noreply@anthropic.com', date: ago(3) } } }, { sha: 'x', commit: { author: { email: 'me@x' } } }]],
    [`${base}/actions/runs`, { workflow_runs: [{ status: 'in_progress', updated_at: ago(1) }] }],
    [base, { private: true }]
  ])
  const r = await readRepo(gh, 'vanoorschot-dev/link-pilot', cfg, NOW)
  assert.equal(r.repo.private, true)
  assert.equal(r.activity[0].role, 'pa')
  assert.deepEqual(r.openTasks.map((t) => [t.kind, t.number, t.waiting]), [['pr', 7, false], ['pr', 9, true], ['issue', 5, true], ['pr', 6, false]])
  assert.equal(r.prs.get(7).byPa, true)
  assert.equal(r.prs.get(6).byPa, false)
  assert.equal(r.mergedPrs7d, 1)
  assert.equal(r.closedIssues7d, 1)
  assert.equal(r.latestMerged.number, 8)
  assert.equal(r.paLastAt, ago(3))
  assert.deepEqual(r.builder, { running: true, lastRunAt: ago(1) })
})

test('a public repo has no builder', async () => {
  const base = '/repos/SebastiaanvanOorschot/HobbyHub'
  const gh = fakeGh([[`${base}/`, []], [base, { private: false }]])
  const r = await readRepo(gh, 'SebastiaanvanOorschot/HobbyHub', cfg, NOW)
  assert.equal(r.builder, null)
  assert.equal(r.latestMerged, null)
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
