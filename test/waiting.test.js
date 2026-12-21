import { test } from 'node:test'
import assert from 'node:assert/strict'
import { whatWaits } from '../src/waiting.js'
import { ago, conversation, repoResult } from './helpers.js'

const assistant = (conversations) => repoResult({ fullName: 'vanoorschot-dev/assistant', private: true, conversations })
const compare = { url: 'https://github.com/vanoorschot-dev/assistant/compare/master...vanoorschot-assistant:assistant:b1', head: 'vanoorschot-assistant:b1' }
const short = ({ lines, queued }) => ({
  lines: lines.map((l) => [l.action, l.item.number, l.closes.map((i) => i.number).join(',') || null, l.at]),
  queued: queued.map((q) => [q.repo.name, q.number, q.at])
})

test('nothing waits without the label', () => {
  assert.deepEqual(whatWaits([]), { lines: [], queued: [] })
  // An open pull request without the label: the agents are still busy with it.
  const busy = assistant([conversation({ kind: 'pr', number: 963, createdAt: ago(30) })])
  assert.deepEqual(whatWaits([busy]), { lines: [], queued: [] })
})

test('the three kinds of waiting items', () => {
  const repo = assistant([
    conversation({ number: 901, labelled: true, labelAt: ago(50), compare }),
    conversation({ number: 902, labelled: true, labelAt: ago(40) }),
    conversation({ kind: 'pr', number: 903, labelled: true, labelAt: ago(30), createdAt: ago(60) })
  ])
  assert.deepEqual(short(whatWaits([repo])), {
    lines: [
      ['open-pr', 901, null, ago(50)],
      ['answer', 902, null, ago(40)],
      ['review', 903, null, ago(30)]
    ],
    queued: []
  })
})

test("a stranger's pull request that closes a labelled issue leaves the issue's own line", () => {
  const hobby = (conversations) => repoResult({ fullName: 'SebastiaanvanOorschot/HobbyHub', private: false, conversations })
  const stranger = { kind: 'pr', number: 70, createdAt: ago(5), closes: ['vanoorschot-dev/assistant#952'], head: 'vanoorschot-assistant:b1', fromTeam: false }
  const repo = assistant([conversation({ number: 952, labelled: true, labelAt: ago(90), compare })])
  // not shown, and the issue still says Open PR
  assert.deepEqual(short(whatWaits([repo, hobby([conversation(stranger)])])).lines, [['open-pr', 952, null, ago(90)]])
  // with the label on itself it is shown, on its own line
  const labelled = conversation({ ...stranger, labelled: true, labelAt: ago(3) })
  assert.deepEqual(short(whatWaits([repo, hobby([labelled])])).lines, [['open-pr', 952, null, ago(90)], ['review', 70, null, ago(3)]])
})

test('a labelled draft pull request is a question, not a review', () => {
  const repo = assistant([conversation({ kind: 'pr', number: 903, draft: true, labelled: true, labelAt: ago(30) })])
  assert.equal(whatWaits([repo]).lines[0].action, 'answer')
})

test('an issue together with its pull request is one line', () => {
  const desk = repoResult({
    fullName: 'vanoorschot-dev/agent-desk',
    private: false,
    conversations: [conversation({ kind: 'pr', number: 8, createdAt: ago(20), closes: ['vanoorschot-dev/assistant#951'] })]
  })
  const issue = assistant([conversation({ number: 951, labelled: true, labelAt: ago(90) })])
  const { lines } = whatWaits([issue, desk])
  assert.equal(lines.length, 1)
  assert.equal(lines[0].action, 'review')
  assert.equal(lines[0].item.number, 8)
  assert.deepEqual(lines[0].closes.map((i) => i.number), [951])
  // waiting since the pull request was opened, not since the label
  assert.equal(lines[0].at, ago(20))
})

test('once the pull request of a compare link is open, it is one review line', () => {
  const repo = assistant([
    conversation({ number: 952, labelled: true, labelAt: ago(90), compare }),
    conversation({ kind: 'pr', number: 963, createdAt: ago(10), head: 'vanoorschot-assistant:b1' })
  ])
  assert.deepEqual(short(whatWaits([repo])).lines, [['review', 963, '952', ago(10)]])
})

test('a compare link whose pull request is still a draft is a question', () => {
  const repo = assistant([
    conversation({ number: 952, labelled: true, labelAt: ago(90), compare }),
    conversation({ kind: 'pr', number: 963, draft: true, head: 'vanoorschot-assistant:b1' })
  ])
  assert.deepEqual(short(whatWaits([repo])).lines, [['answer', 952, null, ago(90)]])
})

test('an answer by Sebastiaan after the label takes it off his list and queues it', () => {
  const repo = assistant([
    conversation({ number: 952, labelled: true, labelAt: ago(60), ownerAnsweredAt: ago(5) }),
    conversation({ kind: 'pr', number: 963, createdAt: ago(30), closes: ['vanoorschot-dev/assistant#952'] }),
    // answered before the label was set: still waiting
    conversation({ number: 953, labelled: true, labelAt: ago(20), ownerAnsweredAt: ago(25) })
  ])
  assert.deepEqual(short(whatWaits([repo])), {
    lines: [['answer', 953, null, ago(20)]],
    queued: [['assistant', 952, ago(5)]]
  })
})

test('a review on the pull request also counts as his answer', () => {
  const repo = assistant([
    conversation({ number: 952, labelled: true, labelAt: ago(60) }),
    conversation({ kind: 'pr', number: 963, createdAt: ago(30), closes: ['vanoorschot-dev/assistant#952'], ownerAnsweredAt: ago(2) })
  ])
  assert.deepEqual(short(whatWaits([repo])), { lines: [], queued: [['assistant', 963, ago(2)]] })
})

test('without a known label time it waits since it was opened', () => {
  const repo = assistant([conversation({ number: 907, labelled: true, createdAt: ago(300), ownerAnsweredAt: ago(1) })])
  assert.deepEqual(short(whatWaits([repo])).lines, [['answer', 907, null, ago(300)]])
})
