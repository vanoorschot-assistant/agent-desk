// What the board says about Sebastiaan's next steps: the top of the Backlog
// column (the cards he can drag to Ready next, because nothing blocks them
// any more), and the cards In progress (the Secretary is still working on
// them, so they are not his step yet).
//
// Reading the board needs the organization permission Projects: Read on the
// org's token; "blocked by" needs the repository permission Issues: Read.
// Docs:
// https://docs.github.com/rest/projects/fields#list-project-fields-for-organization
// https://docs.github.com/rest/projects/items#list-items-for-an-organization-owned-project
// https://docs.github.com/rest/issues/issue-dependencies#list-dependencies-an-issue-is-blocked-by

import { itemKey, openBlockers, repoFromApiUrl } from './github.js'

const STATUS_FIELD = 'Status'
const BACKLOG = 'Backlog'
const IN_PROGRESS = 'In progress'
// How many cards the owner's list suggests at a time.
export const DRAG_SHOWN = 2

const boardUrl = (board) => `https://github.com/orgs/${board.org}/projects/${board.number}`

const repoOf = (content) => repoFromApiUrl(content?.repository_url)

// Every open issue or pull request on the board that isn't archived, with
// its column as `status`, in the order of GitHub's list (on 21 Dec the same
// as the board's own order, as GraphQL gives it). Draft cards have no repo
// and are left out.
async function openItems(gh, { org, number }) {
  const fields = await gh.get(`/orgs/${org}/projectsV2/${number}/fields?per_page=100`, org)
  const status = fields.find((f) => f.name === STATUS_FIELD && f.data_type === 'single_select')
  if (!status) throw new Error(`board ${org}/${number} has no ${STATUS_FIELD} field`)
  const items = await gh.getAll(`/orgs/${org}/projectsV2/${number}/items?per_page=100&fields[]=${status.id}`, org)
  const statusOf = (item) => item.fields?.find((f) => f.id === status.id)?.value?.name?.raw
  return items
    .filter((i) => !i.archived_at && i.content?.state === 'open' && repoOf(i.content))
    .map((i) => ({ ...i, status: statusOf(i) }))
}

// The top DRAG_SHOWN Backlog issues that nothing open blocks, top first, as
// `{ repo: { fullName, name }, number, title, url, at, boardUrl }`. Pull
// requests are left out: only an issue can be dragged to Ready and started.
async function cardsToDrag(gh, items, board) {
  const cards = []
  for (const item of items.filter((i) => i.content_type === 'Issue' && i.status === BACKLOG)) {
    if (cards.length === DRAG_SHOWN) break
    const fullName = repoOf(item.content)
    if ((await openBlockers(gh, fullName, item.content.number)).length) continue
    cards.push({
      repo: { fullName, name: fullName.split('/').pop() },
      number: item.content.number,
      title: item.content.title,
      url: item.content.html_url,
      // When the card last changed on the board: about when it reached Backlog.
      at: item.updated_at,
      boardUrl: boardUrl(board)
    })
  }
  return cards
}

// `{ cards, inProgress }`: the cards to drag (see cardsToDrag), and the
// item keys ("owner/name#12", lower case) of the open issues and pull
// requests In progress. Throws when GitHub can't be read; the collector
// knows neither then.
export async function readBoard(gh, board) {
  const items = await openItems(gh, board)
  return {
    cards: await cardsToDrag(gh, items, board),
    inProgress: items.filter((i) => i.status === IN_PROGRESS).map((i) => itemKey(repoOf(i.content), i.content.number))
  }
}
