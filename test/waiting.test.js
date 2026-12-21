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
// The board as readBoard gives it.
const board = (cards = [], inProgress = []) => ({ cards, inProgress })
// An item with the install label whose change is in, handed off.
const install = (number, over = {}) => ({ kind: 'issue', number, title: 'Example install', url: `u${number}`, createdAt: ago(600), mergedAt: ago(100), labelAt: null, runbook: null, handedOff: true, blockedBy: [], ...over })
const short = ({ lines, queued, fixing }) => ({
  lines: lines.map((l) => [l.action, l.item.number, l.closes.map((i) => i.number).join(',') || null, l.at]),
  queued: queued.map((q) => [q.repo.name, q.number, q.at]),
  fixing: fixing.map((f) => [f.item.number, f.reason])
})
const heldOf = ({ held }) => held.map((h) => [h.action, h.item.number, h.reason])

test('nothing to do without the label, a green gate, an install or a board', () => {
  assert.deepEqual(nextSteps([]), { lines: [], queued: [], fixing: [], held: [] })
  // An open pull request without the label or a gate: the agents are still busy with it.
  const busy = assistant([conversation({ kind: 'pr', number: 963, createdAt: ago(30) })])
  assert.deepEqual(nextSteps([busy]), { lines: [], queued: [], fixing: [], held: [] })
})

test('every kind of step, in the order merge, open, step, answer, install, drag', () => {
  const repo = assistant(
    [
      conversation({ number: 902, labelled: true, labelAt: ago(40), botFirstLine: 'Which port?' }),
      handedOff({ number: 901, labelAt: ago(50), compare: { ...compare, head: 'vanoorschot-assistant:b9' } }),
      handedOff({ number: 907, labelAt: ago(45), compare: null, steps: { count: 1, current: { number: 1, text: 'Look at the page', url: null } } }),
      conversation({ kind: 'pr', number: 903, createdAt: ago(30), gate: gate('success') })
    ],
    { installs: [install(904, { createdAt: ago(500), labelAt: ago(20) })] }
  )
  assert.deepEqual(short(nextSteps([repo], board([card(905, ago(1)), card(906, ago(900))]))), {
    lines: [
      ['merge', 903, null, ago(30)],
      ['open', 901, null, ago(50)],
      ['step', 907, null, ago(45)],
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
  assert.deepEqual(short(nextSteps([assistant([], { installs: [install(901, { labelAt: ago(10) })] })])).lines, [['install', 901, null, ago(10)]])
  assert.deepEqual(short(nextSteps([assistant([], { installs: [install(902)] })])).lines, [['install', 902, null, ago(600)]])
})

test('no board, or a board that could not be read: no cards to drag', () => {
  assert.deepEqual(nextSteps([assistant([])], null).lines, [])
  assert.deepEqual(nextSteps([assistant([])], board()).lines, [])
})

test('two installs: only the one whose change got in first is his, across repos', () => {
  const web = repoResult({ fullName: 'vanoorschot-dev/webserver', private: true, installs: [install(931, { mergedAt: ago(200) })] })
  const repo = assistant([], { installs: [install(901, { mergedAt: ago(50) }), install(902, { kind: 'pr', mergedAt: ago(100) })] })
  const steps = nextSteps([repo, web])
  assert.deepEqual(short(steps).lines, [['install', 931, null, ago(600)]])
  assert.deepEqual(heldOf(steps), [
    ['install', 902, 'waits for webserver#931 to be installed first'],
    ['install', 901, 'waits for webserver#931 to be installed first']
  ])
  // once its label is gone, the next one is his
  const next = nextSteps([repo])
  assert.deepEqual(short(next).lines, [['install', 902, null, ago(600)]])
  assert.deepEqual(heldOf(next), [['install', 901, 'waits for assistant#902 to be installed first']])
})

test('two installs for the same runbook file are one line, for the newest merged one', () => {
  const file = 'https://github.com/vanoorschot-dev/assistant/blob/master/docs/runbook.md'
  const repo = assistant([], {
    installs: [
      install(902, { mergedAt: ago(50), runbook: `${file}#step-9` }),
      install(901, { mergedAt: ago(300), runbook: `${file}#step-4` }),
      install(903, { mergedAt: ago(10), runbook: 'https://github.com/vanoorschot-dev/assistant/blob/master/docs/other.md' })
    ]
  })
  const steps = nextSteps([repo])
  assert.equal(steps.lines.length, 1)
  assert.equal(steps.lines[0].item.number, 902)
  assert.equal(steps.lines[0].item.runbook, `${file}#step-9`)
  assert.deepEqual(steps.lines[0].also.map((i) => i.number), [901])
  // the other file waits for both
  assert.deepEqual(heldOf(steps), [['install', 903, 'waits for assistant#902 and assistant#901 to be installed first']])
  // without a runbook, two items are never one line
  const bare = nextSteps([assistant([], { installs: [install(901, { mergedAt: ago(300) }), install(902, { mergedAt: ago(50) })] })])
  assert.deepEqual(bare.lines.map((l) => [l.item.number, l.also.length]), [[901, 0]])
})

test('an install that has to wait is held under the Secretary, never his', () => {
  const held = (over, inProgress = []) => {
    const steps = nextSteps([assistant([], { installs: [install(901, over)] })], board([], inProgress))
    return [steps.lines.length, heldOf(steps)]
  }
  assert.deepEqual(held({ blockedBy: [{ fullName: 'vanoorschot-dev/webserver', number: 940 }] }), [0, [['install', 901, 'blocked by webserver#940']]])
  assert.deepEqual(held({ handedOff: false }), [0, [['install', 901, 'no hand-off yet']]])
  assert.deepEqual(held({ blockedBy: null }), [0, [['install', 901, 'could not read what blocks it on GitHub']]])
  assert.deepEqual(held({}, ['vanoorschot-dev/assistant#901']), [0, [['install', 901, 'the Secretary is still working on it (card In progress)']]])
})

test('a handed-off item blocked by an open issue, or whose card is In progress, is held', () => {
  const blocker = [{ fullName: 'vanoorschot-dev/assistant', number: 950 }]
  // open
  const open = nextSteps([assistant([handedOff({ blockedBy: blocker })])])
  assert.deepEqual(open.lines, [])
  assert.deepEqual(heldOf(open), [['open', 952, 'blocked by assistant#950']])
  // merge: the issue the pull request closes is blocked, or the pull request's card is In progress
  const merge = nextSteps([assistant([handedOff({ blockedBy: blocker }), herPr({ gate: gate('success') })])])
  assert.deepEqual(merge.lines, [])
  assert.deepEqual(heldOf(merge), [['merge', 963, 'blocked by assistant#950']])
  const working = nextSteps([assistant([handedOff(), herPr({ gate: gate('success') })])], board([], ['vanoorschot-dev/assistant#963']))
  assert.deepEqual(heldOf(working), [['merge', 963, 'the Secretary is still working on it (card In progress)']])
  // a held line still keeps its time
  assert.equal(open.held[0].at, ago(90))
})

test('a question is always his, also when blocked or In progress: answering is what she waits for', () => {
  const question = conversation({ number: 902, labelled: true, labelAt: ago(40), blockedBy: [{ fullName: 'vanoorschot-dev/assistant', number: 950 }] })
  const steps = nextSteps([assistant([question])], board([], ['vanoorschot-dev/assistant#902']))
  assert.deepEqual(short(steps).lines, [['answer', 902, null, ago(40)]])
  assert.deepEqual(steps.held, [])
})

test('without a board, no card is known to be In progress', () => {
  assert.deepEqual(short(nextSteps([assistant([handedOff()])], null)).lines, [['open', 952, null, ago(90)]])
})

// Steps as readRepo reads them from a hand-off.
const stepsAt = (number, count = 3, url = 'https://github.com/SebastiaanvanOorschot/HobbyHub/pull/913') => ({ count, current: { number, text: 'Merge HobbyHub#913', url } })

test('a hand-off with steps: the current step is the line, instead of open or merge', () => {
  const steps = nextSteps([assistant([handedOff({ steps: stepsAt(2) }), herPr({ gate: gate('success') })])])
  assert.deepEqual(short(steps).lines, [['step', 952, null, ago(90)]])
  assert.deepEqual(steps.lines[0].step, stepsAt(2).current)
  assert.equal(steps.lines[0].steps, 3)
  assert.deepEqual(steps.held, [])
})

test('every step done: the issue goes on as without steps', () => {
  const done = { count: 2, current: null }
  assert.deepEqual(short(nextSteps([assistant([handedOff({ steps: done }), herPr({ gate: gate('success') })])])).lines, [['merge', 963, '952', ago(10)]])
  assert.deepEqual(short(nextSteps([assistant([handedOff({ steps: done })])])).lines, [['open', 952, null, ago(90)]])
})

test('a step is held like any line, and his answer after the label queues it', () => {
  const blocked = nextSteps([assistant([handedOff({ steps: stepsAt(1), blockedBy: [{ fullName: 'vanoorschot-dev/assistant', number: 950 }] })])])
  assert.deepEqual(blocked.lines, [])
  assert.deepEqual(heldOf(blocked), [['step', 952, 'blocked by assistant#950']])
  // its pull request closed without merging, or its review gate not green yet
  for (const reason of ['closed without merging', 'review-gate not green yet (no hand-off yet)']) {
    const waiting = nextSteps([assistant([handedOff({ steps: { count: 3, current: { ...stepsAt(1).current, waitsFor: reason } } })])])
    assert.deepEqual(waiting.lines, [])
    assert.deepEqual(heldOf(waiting), [['step', 952, reason]])
  }
  const answered = nextSteps([assistant([handedOff({ steps: stepsAt(1), ownerAnsweredAt: ago(5) })])])
  assert.deepEqual(short(answered), { lines: [], queued: [['assistant', 952, ago(5)]], fixing: [] })
})
