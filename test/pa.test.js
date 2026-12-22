import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PA_ACTIVE_MS, PA_CLOCK_SKEW_MS, lastActiveFromBody, paIsWorking, paNextChangeAt, readPaStatus } from '../src/pa.js'
import { NOW, ago, testConfig } from './helpers.js'

const cfg = testConfig()
const AT = '2026-12-16T11:50:00Z'
const statusIssue = (over = {}) => ({ number: 40, state: 'open', title: 'PA status', user: { login: 'SebastiaanvanOorschot' }, body: `PA last active: ${AT}`, ...over })

test('the last active time: one line, UTC to the second, with the Z', () => {
  assert.equal(lastActiveFromBody(`PA last active: ${AT}`), '2026-12-16T11:50:00.000Z')
  // other lines around it, Windows line ends, spaces around the line
  assert.equal(lastActiveFromBody(`Kept by the PA.\r\n  PA last active: ${AT}  \r\nmore`), '2026-12-16T11:50:00.000Z')
})

test('an unreadable last active line counts as none', () => {
  for (const body of [
    null,
    '',
    'Nothing here',
    'PA last active: 2026-12-16T11:50:00', // no Z
    'PA last active: 2026-12-16T12:50:00+01:00', // an offset
    'PA last active: 2026-12-16T11:50:00.123Z', // fractions
    'PA last active: 2026-12-16 11:50:00Z', // no T
    'PA last active: 2026-02-30T11:50:00Z', // no such day
    'PA last active:2026-12-16T11:50:00Z', // no space
    'pa last active: 2026-12-16T11:50:00Z', // other case
    `PA last active: ${AT} (approx.)`, // more after the time
    `PA last active: ${AT}\nPA last active: ${AT}` // twice
  ]) {
    assert.equal(lastActiveFromBody(body), null, String(body))
  }
})

test('only one open "PA status" issue by Sebastiaan counts', () => {
  assert.deepEqual(readPaStatus([statusIssue()], cfg), { numbers: [40], lastActiveAt: '2026-12-16T11:50:00.000Z' })
  // missing
  assert.deepEqual(readPaStatus([], cfg), { numbers: [], lastActiveAt: null })
  // someone else's, a closed one, a pull request, another title: not the PA status
  const others = [
    statusIssue({ number: 41, user: { login: 'stranger' } }),
    statusIssue({ number: 42, state: 'closed' }),
    statusIssue({ number: 43, pull_request: {} }),
    statusIssue({ number: 44, title: 'PA status ' }),
    statusIssue({ number: 45, title: 'pa status' })
  ]
  assert.deepEqual(readPaStatus(others, cfg), { numbers: [], lastActiveAt: null })
  assert.deepEqual(readPaStatus([...others, statusIssue()], cfg).numbers, [40])
  // two of his: both are kept off the desk, and neither is believed
  assert.deepEqual(readPaStatus([statusIssue(), statusIssue({ number: 46 })], cfg), { numbers: [40, 46], lastActiveAt: null })
})

test('working until 20 minutes after the last active time, then idle', () => {
  const at = new Date(NOW).toISOString()
  assert.equal(paIsWorking(at, NOW), true)
  assert.equal(paIsWorking(at, NOW + PA_ACTIVE_MS - 1), true)
  assert.equal(paIsWorking(at, NOW + PA_ACTIVE_MS), false)
  assert.equal(paIsWorking(null, NOW), false)
})

test('a time ahead of the clock counts only within the allowance', () => {
  assert.equal(paIsWorking(new Date(NOW + PA_CLOCK_SKEW_MS).toISOString(), NOW), true)
  assert.equal(paIsWorking(new Date(NOW + PA_CLOCK_SKEW_MS + 1000).toISOString(), NOW), false)
})

test('the next change: the end of the working time, or when a time ahead becomes believed', () => {
  assert.equal(paNextChangeAt(null, NOW), null)
  assert.equal(paNextChangeAt(ago(5), NOW), NOW - 5 * 60_000 + PA_ACTIVE_MS)
  assert.equal(paNextChangeAt(ago(30), NOW), null)
  const ahead = NOW + 10 * 60_000
  assert.equal(paNextChangeAt(new Date(ahead).toISOString(), NOW), ahead - PA_CLOCK_SKEW_MS)
})
