import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readBoard } from '../src/board.js'
import { ago } from './helpers.js'

const BOARD = { org: 'vanoorschot-dev', number: 1 }
const STATUS = { id: 77, name: 'Status', data_type: 'single_select' }
const FIELDS = [{ id: 76, name: 'Title', data_type: 'title' }, STATUS]

// One card on the board, as GitHub's list gives it.
function item(number, status, over = {}) {
  return {
    content_type: 'Issue',
    archived_at: null,
    updated_at: ago(number),
    content: { number, title: 'Example card', html_url: `u${number}`, state: 'open', repository_url: 'https://api.github.com/repos/vanoorschot-dev/assistant' },
    fields: [{ id: STATUS.id, name: 'Status', value: { name: { raw: status } } }],
    ...over
  }
}

// A fake GitHub: the board's fields and items, and per issue what blocks it.
function fakeGh({ fields = FIELDS, items = [], blockedBy = {}, calls = [] }) {
  const answer = (path) => {
    calls.push(path)
    if (path.startsWith('/orgs/vanoorschot-dev/projectsV2/1/fields')) return fields
    if (path.startsWith(`/orgs/vanoorschot-dev/projectsV2/1/items?per_page=100&fields[]=${STATUS.id}`)) return items
    const blocked = path.match(/^\/repos\/vanoorschot-dev\/assistant\/issues\/(\d+)\/dependencies\/blocked_by/)
    if (blocked) return blockedBy[blocked[1]] ?? []
    throw new Error(`unexpected ${path}`)
  }
  return { get: async (path) => answer(path), getAll: async (path) => answer(path) }
}

const numbers = (board) => board.cards.map((c) => c.number)

test('the top two Backlog cards that nothing open blocks, in the board order', async () => {
  const items = [
    item(950, 'Done'),
    item(901, 'Backlog'),
    item(902, 'Backlog'),
    item(903, 'Backlog'),
    item(904, 'Backlog'),
    item(905, 'Ready')
  ]
  // 901 waits for an open issue; 902's blocker is closed
  const blockedBy = { 901: [{ number: 960, state: 'open' }, { number: 961, state: 'closed' }], 902: [{ number: 961, state: 'closed' }] }
  const calls = []
  const board = await readBoard(fakeGh({ items, blockedBy, calls }), BOARD)
  assert.deepEqual(numbers(board), [902, 903])
  assert.deepEqual(board.cards[0], {
    repo: { fullName: 'vanoorschot-dev/assistant', name: 'assistant' },
    number: 902,
    title: 'Example card',
    url: 'u902',
    at: ago(902),
    boardUrl: 'https://github.com/orgs/vanoorschot-dev/projects/1'
  })
  // reading stops once two are found
  assert.equal(calls.some((p) => p.includes('/issues/904/')), false)
})

test('draft cards, pull requests, closed and archived issues are never suggested', async () => {
  const items = [
    item(901, 'Backlog', { content_type: 'DraftIssue' }),
    item(902, 'Backlog', { content_type: 'PullRequest' }),
    item(903, 'Backlog', { archived_at: ago(1) }),
    { ...item(904, 'Backlog'), content: { ...item(904, 'Backlog').content, state: 'closed' } },
    item(905, 'Backlog', { fields: [] }),
    item(906, 'Backlog')
  ]
  assert.deepEqual(numbers(await readBoard(fakeGh({ items }), BOARD)), [906])
})

test('everything in Backlog blocked: nothing to drag', async () => {
  const items = [item(901, 'Backlog'), item(902, 'Backlog')]
  const blockedBy = { 901: [{ state: 'open' }], 902: [{ state: 'open' }] }
  assert.deepEqual(await readBoard(fakeGh({ items, blockedBy }), BOARD), { cards: [], inProgress: [] })
})

test('the open issues and pull requests In progress, as item keys', async () => {
  const items = [
    item(901, 'In progress'),
    item(902, 'In progress', { content_type: 'PullRequest' }),
    { ...item(903, 'In progress'), content: { ...item(903, 'In progress').content, state: 'closed', repository_url: 'https://api.github.com/repos/SebastiaanvanOorschot/HobbyHub' } },
    { ...item(904, 'In progress'), content: { ...item(904, 'In progress').content, repository_url: 'https://api.github.com/repos/SebastiaanvanOorschot/HobbyHub' } },
    item(905, 'In progress', { archived_at: ago(1) }),
    item(906, 'In progress', { content_type: 'DraftIssue', content: { title: 'Draft' } }),
    item(907, 'In review')
  ]
  const { inProgress } = await readBoard(fakeGh({ items }), BOARD)
  assert.deepEqual(inProgress, ['vanoorschot-dev/assistant#901', 'vanoorschot-dev/assistant#902', 'sebastiaanvanoorschot/hobbyhub#904'])
})

test('a board without a Status field, or that GitHub refuses, throws', async () => {
  await assert.rejects(readBoard(fakeGh({ fields: [{ id: 76, name: 'Title', data_type: 'title' }] }), BOARD), /has no Status field/)
  const refused = { get: async () => { throw new Error('GitHub /orgs/vanoorschot-dev/projectsV2/1/fields answered 403') }, getAll: async () => [] }
  await assert.rejects(readBoard(refused, BOARD), /403/)
})
