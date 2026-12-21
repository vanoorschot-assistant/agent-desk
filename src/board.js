// The top of the board's Backlog column: the cards Sebastiaan can drag to
// Ready next, because nothing blocks them any more.
//
// Reading the board needs the organization permission Projects: Read on the
// org's token; "blocked by" needs the repository permission Issues: Read.
// Docs:
// https://docs.github.com/rest/projects/fields#list-project-fields-for-organization
// https://docs.github.com/rest/projects/items#list-items-for-an-organization-owned-project
// https://docs.github.com/rest/issues/issue-dependencies#list-dependencies-an-issue-is-blocked-by

const STATUS_FIELD = 'Status'
const BACKLOG = 'Backlog'
// How many cards the owner's list suggests at a time.
export const DRAG_SHOWN = 2

const boardUrl = (board) => `https://github.com/orgs/${board.org}/projects/${board.number}`

// "owner/name" of an item's repo, from its API address.
const repoOf = (content) => String(content?.repository_url ?? '').split('/repos/')[1] ?? ''

// Every open issue in Backlog, in the order of GitHub's list (on 21 Dec the
// same as the board's own order, as GraphQL gives it). Draft cards and pull
// requests are left out: only an issue can be dragged to Ready and started.
async function backlogIssues(gh, { org, number }) {
  const fields = await gh.get(`/orgs/${org}/projectsV2/${number}/fields?per_page=100`, org)
  const status = fields.find((f) => f.name === STATUS_FIELD && f.data_type === 'single_select')
  if (!status) throw new Error(`board ${org}/${number} has no ${STATUS_FIELD} field`)
  const items = await gh.getAll(`/orgs/${org}/projectsV2/${number}/items?per_page=100&fields[]=${status.id}`, org)
  const statusOf = (item) => item.fields?.find((f) => f.id === status.id)?.value?.name?.raw
  return items.filter((i) => i.content_type === 'Issue' && !i.archived_at && i.content?.state === 'open' && repoOf(i.content) && statusOf(i) === BACKLOG)
}

// Is every issue that blocks this one closed?
async function unblocked(gh, fullName, issueNumber) {
  const [owner] = fullName.split('/')
  const blockers = await gh.getAll(`/repos/${fullName}/issues/${issueNumber}/dependencies/blocked_by?per_page=100`, owner)
  return blockers.every((b) => b.state === 'closed')
}

// The top DRAG_SHOWN Backlog cards that nothing open blocks, top first, as
// `{ repo: { fullName, name }, number, title, url, at, boardUrl }`. Throws
// when GitHub can't be read; the collector shows no cards then.
export async function readBoard(gh, board) {
  const ready = []
  for (const item of await backlogIssues(gh, board)) {
    if (ready.length === DRAG_SHOWN) break
    const fullName = repoOf(item.content)
    if (!(await unblocked(gh, fullName, item.content.number))) continue
    ready.push({
      repo: { fullName, name: fullName.split('/').pop() },
      number: item.content.number,
      title: item.content.title,
      url: item.content.html_url,
      // When the card last changed on the board: about when it reached Backlog.
      at: item.updated_at,
      boardUrl: boardUrl(board)
    })
  }
  return ready
}
