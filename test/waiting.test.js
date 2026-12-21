import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nextSteps } from '../src/waiting.js'
import { ago, conversation, gate, repoResult } from './helpers.js'

const assistant = (conversations, over = {}) => repoResult({ fullName: 'vanoorschot-dev/assistant', private: true, conversations, ...over })
const compare = { url: 'https://github.com/vanoorschot-dev/assistant/compare/master...vanoorschot-assistant:assistant:b1?quick_pull=1&title=Example+task&body=Closes+%23952', head: 'vanoorschot-assistant:b1' }
// A labelled issue the Secretary handed off with a compare link.
const handedOff = (over = {}) => conversation({ number: 952, labelled: true, labelAt: ago(90), handedOff: true, compare, ...over })
// Her pull request from the branch of that compare link.
const herPr = (over = {}) => conversation({ kind: 'pr', number: 963, createdAt: ago(10), head: 'vanoorschot-assistant:b1', bySecretary: true, ...over })
const card = (number, at) => ({ repo: { fullName: 'vanoorschot-dev/assistant', name: 'assistant' }, number, title: 'Example card', url: `u${number}`, at, boardUrl: 'board' })
const short = ({ lines, queued, fixing }) => ({
  lines: lines.map((l) => [l.action, l.item.number, l.closes.map((i) => i.number).join(',') || null, l.at]),
  queued: queued.map((q) => [q.repo.name, q.number, q.at]),
  fixing: fixing.map((f) => [f.item.number, f.reason])
})

test('nothing to do without the label, a green gate, an install or a board', () => {
  assert.deepEqual(nextSteps([]), { lines: [], queued: [], fixing: [] })
  // An open pull request without the label or a gate: the agents are still busy with it.
  const busy = assistant([conversation({ kind: 'pr', number: 963, createdAt: ago(30) })])
  assert.deepEqual(nextSteps([busy]), { lines: [], queued: [], fixing: [] })
})

test('every kind of step, in the order merge, open, answer, install, drag', () => {
  const repo = assistant(
    [
      conversation({ number: 902, labelled: true, labelAt: ago(40), botFirstLine: 'Which port?' }),
      handedOff({ number: 901, labelAt: ago(50), compare: { ...compare, head: 'vanoorschot-assistant:b9' } }),
      conversation({ kind: 'pr', number: 903, createdAt: ago(30), gate: gate('success') })
    ],
    { installs: [{ kind: 'issue', number: 904, title: 'Example install', url: 'u904', createdAt: ago(500), labelAt: ago(20), runbook: null }] }
  )
  assert.deepEqual(short(nextSteps([repo], [card(905, ago(1)), card(906, ago(900))])), {
    lines: [
      ['merge', 903, null, ago(30)],
      ['open', 901, null, ago(50)],
      ['answer', 902, null, ago(40)],
      ['install', 904, null, ago(20)],
      // the board's order, not the time
      ['drag', 905, null, ago(1)],
      ['drag', 906, null, ago(900)]
    ],
    queued: [],
    fixing: []
  })
})

test('within a step, longest waiting first', () => {
  const repo = assistant([
    conversation({ number: 901, labelled: true, labelAt: ago(10) }),
    conversation({ number: 902, labelled: true, labelAt: ago(40) })
  ])
  assert.deepEqual(short(nextSteps([repo])).lines.map((l) => l[1]), [902, 901])
})

test('a green gate: merge, one line with the issue it closes', () => {
  const repo = assistant([handedOff(), herPr({ gate: gate('success', 'handed off on #952 for abc1234') })])
  assert.deepEqual(short(nextSteps([repo])), { lines: [['merge', 963, '952', ago(10)]], queued: [], fixing: [] })
})

test('a green draft pull request is his to merge too', () => {
  const repo = assistant([handedOff(), herPr({ draft: true, gate: gate('success') })])
  assert.deepEqual(short(nextSteps([repo])).lines, [['merge', 963, '952', ago(10)]])
})

test('a red gate: not on his list, the Secretary is fixing it', () => {
  const repo = assistant([handedOff(), herPr({ gate: gate('failure', 'label needs-sebastiaan missing on #952') })])
  assert.deepEqual(short(nextSteps([repo])), { lines: [], queued: [], fixing: [[963, 'label needs-sebastiaan missing on #952']] })
})

test('a pending, missing or unread gate is not his either', () => {
  for (const g of [gate('pending', 'checking…'), gate('missing', 'no review-gate status yet'), gate('error', 'review-gate could not check: boom'), gate('unread', 'review-gate could not be read (GitHub answered 403)')]) {
    const repo = assistant([handedOff(), herPr({ gate: g })])
    assert.deepEqual(short(nextSteps([repo])), { lines: [], queued: [], fixing: [[963, g.reason]] })
  }
  // a gate without a description still says why
  const bare = assistant([herPr({ gate: gate('failure') })])
  assert.deepEqual(short(nextSteps([bare])).fixing, [[963, 'no review-gate status yet']])
})

test("only the Secretary's own pull requests go on her list", () => {
  // Sebastiaan's or the PA's pull request without a gate: nobody is fixing it.
  const repo = assistant([conversation({ kind: 'pr', number: 963, gate: gate('missing', 'no review-gate status yet') })])
  assert.deepEqual(nextSteps([repo]).fixing, [])
})

test('a hand-off without a pull request: open it', () => {
  assert.deepEqual(short(nextSteps([assistant([handedOff()])])).lines, [['open', 952, null, ago(90)]])
  // the hand-off has a compare link, but none that counts: still the step, without a link
  const noLink = assistant([handedOff({ compare: { url: null, head: null } })])
  assert.deepEqual(short(nextSteps([noLink])).lines, [['open', 952, null, ago(90)]])
})

test('a READY TO MERGE line as her newest comment is not a question', () => {
  // handed off without a compare link (the pull request is elsewhere): nothing for him
  const repo = assistant([conversation({ number: 952, labelled: true, labelAt: ago(90), handedOff: true, botFirstLine: `READY TO MERGE: ${'a'.repeat(40)} · reviewer APPROVE · security NO BLOCKERS` })])
  assert.deepEqual(short(nextSteps([repo])), { lines: [], queued: [], fixing: [] })
})

test('a hand-off whose pull request is open but not green waits for the gate', () => {
  const repo = assistant([handedOff(), herPr({ draft: true, gate: gate('pending', 'checking…') })])
  assert.deepEqual(short(nextSteps([repo])), { lines: [], queued: [], fixing: [[963, 'checking…']] })
})

test("a stranger's pull request that closes a labelled issue leaves the issue's own line", () => {
  const hobby = (conversations) => repoResult({ fullName: 'SebastiaanvanOorschot/HobbyHub', private: false, conversations })
  const stranger = { kind: 'pr', number: 70, createdAt: ago(5), closes: ['vanoorschot-dev/assistant#952'], head: 'vanoorschot-assistant:b1', fromTeam: false, gate: null }
  const repo = assistant([handedOff()])
  // not shown, and the issue still says Open
  assert.deepEqual(short(nextSteps([repo, hobby([conversation(stranger)])])).lines, [['open', 952, null, ago(90)]])
  // with the label on itself it is a question, on its own line
  const labelled = conversation({ ...stranger, labelled: true, labelAt: ago(3) })
  assert.deepEqual(short(nextSteps([repo, hobby([labelled])])).lines, [['open', 952, null, ago(90)], ['answer', 70, null, ago(3)]])
})

test('a labelled pull request without a green gate is a question', () => {
  const repo = assistant([conversation({ kind: 'pr', number: 903, draft: true, labelled: true, labelAt: ago(30) })])
  assert.equal(nextSteps([repo]).lines[0].action, 'answer')
})

test('a green pull request in another repo is one line with the issue it closes', () => {
  const desk = repoResult({
    fullName: 'vanoorschot-dev/agent-desk',
    private: false,
    conversations: [conversation({ kind: 'pr', number: 8, createdAt: ago(20), closes: ['vanoorschot-dev/assistant#951'], gate: gate('success') })]
  })
  const issue = assistant([conversation({ number: 951, labelled: true, labelAt: ago(90), handedOff: true })])
  const { lines } = nextSteps([issue, desk])
  assert.equal(lines.length, 1)
  assert.equal(lines[0].action, 'merge')
  assert.equal(lines[0].item.number, 8)
  assert.deepEqual(lines[0].closes.map((i) => i.number), [951])
  // waiting since the pull request was opened, not since the label
  assert.equal(lines[0].at, ago(20))
})

test('an answer by Sebastiaan after the label takes it off his list and queues it', () => {
  const repo = assistant([
    handedOff({ labelAt: ago(60), ownerAnsweredAt: ago(5) }),
    herPr({ createdAt: ago(30), gate: gate('success') }),
    // answered before the label was set: still waiting
    conversation({ number: 953, labelled: true, labelAt: ago(20), ownerAnsweredAt: ago(25) }),
    // a question he answered after the label
    conversation({ number: 954, labelled: true, labelAt: ago(20), ownerAnsweredAt: ago(15) })
  ])
  assert.deepEqual(short(nextSteps([repo])), {
    lines: [['answer', 953, null, ago(20)]],
    // oldest answer first
    queued: [['assistant', 954, ago(15)], ['assistant', 952, ago(5)]],
    fixing: []
  })
})

test('a review on the pull request also counts as his answer', () => {
  const repo = assistant([handedOff({ labelAt: ago(60) }), herPr({ createdAt: ago(30), ownerAnsweredAt: ago(2), gate: gate('success') })])
  assert.deepEqual(short(nextSteps([repo])), { lines: [], queued: [['assistant', 963, ago(2)]], fixing: [] })
})

test('without a known label time it waits since it was opened', () => {
  const repo = assistant([conversation({ number: 907, labelled: true, createdAt: ago(300), ownerAnsweredAt: ago(1) })])
  assert.deepEqual(short(nextSteps([repo])).lines, [['answer', 907, null, ago(300)]])
})

test('an install waits since its label, or since it was opened', () => {
  const install = (number, labelAt) => ({ kind: 'issue', number, title: 'Example install', url: `u${number}`, createdAt: ago(600), labelAt, runbook: null })
  const repo = assistant([], { installs: [install(901, ago(10)), install(902, null)] })
  assert.deepEqual(short(nextSteps([repo])).lines, [['install', 902, null, ago(600)], ['install', 901, null, ago(10)]])
})

test('no board, or a board that could not be read: no cards to drag', () => {
  assert.deepEqual(nextSteps([assistant([])], null).lines, [])
  assert.deepEqual(nextSteps([assistant([])], []).lines, [])
})
