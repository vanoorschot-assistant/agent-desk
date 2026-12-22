// GitHub webhook deliveries. GitHub signs each body with the shared secret
// (HMAC-SHA256, header X-Hub-Signature-256: sha256=<hex>); anything unsigned
// or signed with another secret is refused. The compare takes the same time
// whatever the input, so the signature can't be guessed byte by byte.
// Docs: https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries

import { createHmac, timingSafeEqual } from 'node:crypto'

// The events that change what the desk shows; anything else is ignored.
export const REFRESH_EVENTS = new Set(['issues', 'issue_comment', 'pull_request', 'pull_request_review', 'workflow_run'])

// The event that can move a hand-off's step in another repo on: a pull
// request opened (a compare step) or merged (a pull request step).
export const movesSteps = (eventName) => eventName === 'pull_request'

export function isSignedBy(secret, body, signatureHeader) {
  if (!secret || typeof signatureHeader !== 'string' || !signatureHeader.startsWith('sha256=')) return false
  const expected = Buffer.from(createHmac('sha256', secret).update(body).digest('hex'))
  const given = Buffer.from(signatureHeader.slice('sha256='.length))
  return given.length === expected.length && timingSafeEqual(given, expected)
}

// The repo a delivery is about, when it is one of the events above; else null.
export function repoToRefresh(eventName, body) {
  if (!REFRESH_EVENTS.has(eventName)) return null
  let payload
  try {
    payload = JSON.parse(body)
  } catch {
    return null
  }
  const name = payload?.repository?.full_name
  return typeof name === 'string' ? name : null
}
