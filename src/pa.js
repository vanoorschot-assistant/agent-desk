// The PA's tile: whether the PA (the Claude app) is at work. The app sends
// no events, so the PA writes when it was last active into the body of one
// open issue in the PA status repo (setting PA_STATUS_REPO), titled exactly
// "PA status" and opened by Sebastiaan:
//
//   PA last active: 2026-12-22T13:09:10Z
//
// The desk shows only THAT the PA works, never on what: nothing of the
// issue reaches the feed but the time. Comments don't count: anyone can
// comment on a public repo, while the body of his issue can only be edited
// by him and those with write access to the repo.

export const PA_STATUS_TITLE = 'PA status'
// How long after its last active time the PA counts as working.
export const PA_ACTIVE_MS = 20 * 60 * 1000
// A time up to this far ahead of the desk's clock still counts: the two
// clocks may differ a little. Anything further ahead isn't believed yet.
export const PA_CLOCK_SKEW_MS = 60 * 1000

const LINE_START = 'PA last active:'
// UTC, whole seconds, with the Z: 2026-12-22T13:09:10Z
const LINE = /^PA last active: (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)$/

// The time on the body's one "PA last active:" line, as an ISO string, or
// null when there is no such line, more than one, or it isn't exactly the
// format above (also a date that doesn't exist, such as 30 February).
export function lastActiveFromBody(body) {
  const lines = String(body ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith(LINE_START))
  if (lines.length !== 1) return null
  const time = lines[0].match(LINE)?.[1]
  if (!time) return null
  const ms = Date.parse(time)
  return Number.isNaN(ms) || new Date(ms).toISOString() !== time.replace('Z', '.000Z') ? null : new Date(ms).toISOString()
}

// What the open issues of the PA status repo say: `numbers`, the issues
// that are the PA status (to keep them off the desk as tasks), and
// `lastActiveAt`, read only when exactly one issue qualifies.
export function readPaStatus(openIssues, config) {
  const owner = config.ownerLogin.toLowerCase()
  const status = openIssues.filter((i) => !i.pull_request && i.state === 'open' && i.title === PA_STATUS_TITLE && String(i.user?.login ?? '').toLowerCase() === owner)
  return { numbers: status.map((i) => i.number), lastActiveAt: status.length === 1 ? lastActiveFromBody(status[0].body) : null }
}

// The PA's last active time from what readRepo found, or null.
export const paLastActive = (repos) => repos.find((r) => r.paStatus)?.paStatus.lastActiveAt ?? null

// Whether a last active time is believed at `now`: not too far ahead.
const believed = (at, now) => at !== null && at <= now + PA_CLOCK_SKEW_MS

// Whether the PA counts as working at `now`.
export function paIsWorking(lastActiveAt, now) {
  const at = lastActiveAt ? Date.parse(lastActiveAt) : null
  return believed(at, now) && now < at + PA_ACTIVE_MS
}

// When the PA's working period ended, as an ISO string, or null when it
// hasn't ended (or there is none). For the idle tile's `since`.
export function paActiveUntil(lastActiveAt, now) {
  const at = lastActiveAt ? Date.parse(lastActiveAt) : null
  return believed(at, now) && now >= at + PA_ACTIVE_MS ? new Date(at + PA_ACTIVE_MS).toISOString() : null
}

// When the PA's tile changes by itself, without a new event: a time ahead
// of the clock becomes believed, or the working period ends. Null when it
// won't change by itself.
export function paNextChangeAt(lastActiveAt, now) {
  if (!lastActiveAt) return null
  const at = Date.parse(lastActiveAt)
  if (!believed(at, now)) return at - PA_CLOCK_SKEW_MS
  return now < at + PA_ACTIVE_MS ? at + PA_ACTIVE_MS : null
}
