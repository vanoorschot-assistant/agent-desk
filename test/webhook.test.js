import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { isSignedBy, repoToRefresh } from '../src/webhook.js'

// Made fresh for each run, so no secret-looking value lives in the repo.
const key = randomBytes(16).toString('hex')
const body = Buffer.from('{"repository":{"full_name":"vanoorschot-dev/agent-desk"}}')
const signature = (b, k = key) => `sha256=${createHmac('sha256', k).update(b).digest('hex')}`

test('accepts only a signature made with the shared secret over the exact body', () => {
  assert.equal(isSignedBy(key, body, signature(body)), true)
  assert.equal(isSignedBy(key, body, undefined), false)
  assert.equal(isSignedBy(key, body, ''), false)
  assert.equal(isSignedBy(key, body, signature(body, randomBytes(16).toString('hex'))), false)
  assert.equal(isSignedBy(key, Buffer.concat([body, Buffer.from(' ')]), signature(body)), false)
  assert.equal(isSignedBy(key, body, signature(body).replace('sha256=', 'sha1=')), false)
  assert.equal(isSignedBy(key, body, `${signature(body)}00`), false)
})

test('without a secret nothing counts as signed', () => {
  assert.equal(isSignedBy('', body, signature(body, '')), false)
})

test('the repo to refresh, only for the events the desk shows', () => {
  for (const name of ['issues', 'issue_comment', 'pull_request', 'pull_request_review', 'workflow_run']) {
    assert.equal(repoToRefresh(name, body.toString()), 'vanoorschot-dev/agent-desk')
  }
  assert.equal(repoToRefresh('push', body.toString()), null)
  assert.equal(repoToRefresh(undefined, body.toString()), null)
  assert.equal(repoToRefresh('issues', 'not json'), null)
  assert.equal(repoToRefresh('issues', '{}'), null)
})

test('an edited issue body refreshes its repo: how the PA status reaches the desk', () => {
  const edited = JSON.stringify({ action: 'edited', issue: { number: 40 }, repository: { full_name: 'vanoorschot-dev/agent-desk' } })
  assert.equal(repoToRefresh('issues', edited), 'vanoorschot-dev/agent-desk')
})
