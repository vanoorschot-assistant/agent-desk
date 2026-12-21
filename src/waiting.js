// Sebastiaan's next steps, from what readRepo found (the open conversations
// and the items with the install label) and the board's Backlog cards.
//
// Each line is one action, in this order:
//   merge    an open team pull request whose review gate is green
//   open     the Secretary's hand-off has a compare link, and no pull request
//            is open for it yet
//   answer   anything with the label whose newest bot comment is not a hand-off
//   install  an item with the install label whose change is in (readRepo
//            keeps only closed issues and merged pull requests)
//   drag     a Backlog card that nothing open blocks (readBoard picks them)
//
// - A hand-off whose pull request has no green gate is not his yet: the
//   Secretary's own pull requests without a green gate are her list,
//   `fixing`, with the gate's reason.
// - His answer after the label takes a merge, open or answer line off at
//   once: the doorbell only removes the label at its next run. It is queued
//   for the Secretary then.
// - An issue and the pull request that closes it are one line.

import { itemKey, newest } from './github.js'

const ORDER = ['merge', 'open', 'answer', 'install', 'drag']

// The steps that make him "waiting": work that is stuck until he acts. A
// drag line is a suggestion from the Backlog, there nearly always, so it
// doesn't count.
const WAITING = new Set(['merge', 'open', 'answer', 'install'])
export const countsAsWaiting = (line) => WAITING.has(line.action)

// The open pull requests of an issue: those that say they close it, and the
// one from the branch of its compare link. Only the bot's and Sebastiaan's
// (`fromTeam`): a stranger's pull request that says "Closes #12" is not
// joined to the issue.
function pullsOf(issue, pulls) {
  return pulls.filter((p) => p.fromTeam && (p.closes.includes(issue.key) || (issue.compare?.head && p.repoKey === issue.repoKey && p.head === issue.compare.head)))
}

// One line, or one queued answer when Sebastiaan answered after the label.
function settle(line, members) {
  const labelAt = newest(members.filter((m) => m.labelled).map((m) => m.labelAt))
  const answeredBy = members.filter((m) => m.ownerAnsweredAt).sort((a, b) => Date.parse(b.ownerAnsweredAt) - Date.parse(a.ownerAnsweredAt))[0]
  if (labelAt && answeredBy && Date.parse(answeredBy.ownerAnsweredAt) > Date.parse(labelAt)) {
    return { queued: { repo: answeredBy.repo, number: answeredBy.number, at: answeredBy.ownerAnsweredAt } }
  }
  // How long it has really been waiting: since the label was set, and for a
  // pull request to merge not before it was opened. Without a label time
  // (not found in its events), since the item was opened.
  const opened = line.action === 'merge' ? line.item.createdAt : null
  const at = newest([labelAt, opened]) ?? line.item.createdAt
  return { line: { ...line, at } }
}

// What a labelled item that isn't a green pull request asks of him, or null
// when it is handed off and waits for its pull request's gate.
function labelledAction(item, pulls) {
  if (!item.handedOff) return 'answer'
  if (item.kind === 'issue' && item.compare && !pullsOf(item, pulls).length) return 'open'
  return null
}

// By action, then longest waiting first; drag keeps the board's order.
function byStep(a, b) {
  const rank = ORDER.indexOf(a.action) - ORDER.indexOf(b.action)
  if (rank || a.action === 'drag') return rank
  return Date.parse(a.at) - Date.parse(b.at)
}

export function nextSteps(repos, board = null) {
  const items = repos.flatMap((r) =>
    (r.conversations ?? []).map((c) => ({ ...c, repo: r.repo, repoKey: r.repo.fullName.toLowerCase(), key: itemKey(r.repo.fullName, c.number) }))
  )
  const pulls = items.filter((c) => c.kind === 'pr')
  const labelledIssues = items.filter((c) => c.labelled && c.kind === 'issue')
  const results = []
  const done = new Set()

  // Pull requests with a green gate, drafts too (he marks them ready, then
  // merges). The labelled issues they close go on the same line.
  for (const pr of pulls.filter((p) => p.fromTeam && p.gate?.state === 'success')) {
    const issues = labelledIssues.filter((i) => pullsOf(i, [pr]).length)
    for (const m of [pr, ...issues]) done.add(m.key)
    results.push(settle({ action: 'merge', item: pr, closes: issues }, [pr, ...issues]))
  }

  for (const item of items.filter((c) => c.labelled && !done.has(c.key))) {
    const action = labelledAction(item, pulls)
    if (action) results.push(settle({ action, item, closes: [] }, [item]))
  }

  const installs = repos.flatMap((r) => (r.installs ?? []).map((i) => ({ ...i, repo: r.repo })))
  const lines = [
    ...results.filter((r) => r.line).map((r) => r.line),
    ...installs.map((item) => ({ action: 'install', item, closes: [], at: item.labelAt ?? item.createdAt })),
    ...(board ?? []).map((item) => ({ action: 'drag', item, closes: [], at: item.at }))
  ]

  return {
    lines: lines.sort(byStep),
    queued: results.filter((r) => r.queued).map((r) => r.queued).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
    // The Secretary's pull requests without a green gate, oldest first.
    fixing: pulls
      .filter((p) => p.bySecretary && p.gate?.state !== 'success')
      .map((p) => ({ item: p, reason: p.gate?.reason || 'no review-gate status yet' }))
      .sort((a, b) => Date.parse(a.item.createdAt) - Date.parse(b.item.createdAt))
  }
}
