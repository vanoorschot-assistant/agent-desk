// What waits on Sebastiaan, from the open conversations readRepo found.
//
// - Only the label makes something wait on him: an open pull request
//   without it (on itself or on the issue it closes) is still with the agents.
// - His answer after the label takes it off at once: the doorbell only
//   removes the label at its next run. It is queued for the Secretary then.
// - An issue and the pull request that closes it are one line.
//
// Each line is one of:
//   open-pr  the Secretary posted a compare link and no pull request is open for it yet
//   review   an open pull request that isn't a draft
//   answer   anything else with the label

import { itemKey, newest } from './github.js'

// The open pull requests of an issue: those that say they close it, and the
// one from the branch of its compare link. Only the bot's and Sebastiaan's
// (`fromTeam`): a stranger's pull request that says "Closes #12" is not
// joined to the issue, and is only shown if it has the label itself.
function pullsOf(issue, pulls) {
  return pulls.filter((p) => p.fromTeam && (p.closes.includes(issue.key) || (issue.compare && p.repoKey === issue.repoKey && p.head === issue.compare.head)))
}

// One line, or one queued answer when Sebastiaan answered after the label.
function settle(line, members) {
  const labelAt = newest(members.filter((m) => m.labelled).map((m) => m.labelAt))
  const answeredBy = members.filter((m) => m.ownerAnsweredAt).sort((a, b) => Date.parse(b.ownerAnsweredAt) - Date.parse(a.ownerAnsweredAt))[0]
  if (labelAt && answeredBy && Date.parse(answeredBy.ownerAnsweredAt) > Date.parse(labelAt)) {
    return { queued: { repo: answeredBy.repo, number: answeredBy.number, at: answeredBy.ownerAnsweredAt } }
  }
  // How long it has really been waiting: since the label was set, and for a
  // pull request to review not before it was opened. Without a label time
  // (not found in its events), since the item was opened.
  const opened = line.action === 'review' ? line.item.createdAt : null
  const at = newest([labelAt, opened]) ?? line.item.createdAt
  return { line: { ...line, at } }
}

export function whatWaits(repos) {
  const items = repos.flatMap((r) =>
    (r.conversations ?? []).map((c) => ({ ...c, repo: r.repo, repoKey: r.repo.fullName.toLowerCase(), key: itemKey(r.repo.fullName, c.number) }))
  )
  const pulls = items.filter((c) => c.kind === 'pr')
  const labelledIssues = items.filter((c) => c.labelled && c.kind === 'issue')
  const results = []
  const done = new Set()

  // Pull requests ready for review that wait: labelled themselves, or for a
  // labelled issue. The issues they close go on the same line.
  for (const pr of pulls.filter((p) => !p.draft)) {
    const issues = labelledIssues.filter((i) => pullsOf(i, [pr]).length)
    if (!pr.labelled && !issues.length) continue
    for (const m of [pr, ...issues]) done.add(m.key)
    results.push(settle({ action: 'review', item: pr, closes: issues }, [pr, ...issues]))
  }

  for (const item of items.filter((c) => c.labelled && !done.has(c.key))) {
    const opensPr = item.kind === 'issue' && item.compare && !pullsOf(item, pulls).length
    results.push(settle({ action: opensPr ? 'open-pr' : 'answer', item, closes: [] }, [item]))
  }

  return {
    // Longest waiting first.
    lines: results.filter((r) => r.line).map((r) => r.line).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
    queued: results.filter((r) => r.queued).map((r) => r.queued).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  }
}
