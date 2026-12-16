// Server status from Healthchecks.io, which already watches the host and the
// VMs. A read-only API key is enough.
// Docs: https://healthchecks.io/docs/api/

const MONTH_SECONDS = 30 * 24 * 60 * 60

export async function readHealth(config, { fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
  if (!config.healthchecksKey) return null
  const headers = { 'X-Api-Key': config.healthchecksKey }
  const res = await fetchImpl(`${config.healthchecksUrl}/api/v3/checks/`, { headers })
  if (!res.ok) throw new Error(`Healthchecks answered ${res.status}`)
  const { checks = [] } = await res.json()

  const out = []
  for (const c of checks) {
    // Read-only keys give unique_key instead of uuid; flips accepts either.
    const id = c.uuid || c.unique_key
    let uptime = null
    if (id) {
      try {
        const f = await fetchImpl(`${config.healthchecksUrl}/api/v3/checks/${id}/flips/?seconds=${MONTH_SECONDS}`, { headers })
        if (f.ok) uptime = uptimeFromFlips(await f.json(), c.status, now)
      } catch {
        uptime = null
      }
    }
    out.push({ name: c.name, status: c.status, lastPing: c.last_ping ?? null, uptime })
  }
  return out
}

// Share of the last 30 days the check was up, from its list of flips
// (each flip: { timestamp, up: 1 | 0 }). With no flips at all, the state
// hasn't changed for 30 days: 100% if it is up now, 0% if down.
export function uptimeFromFlips(flips, currentStatus, now = Date.now()) {
  const start = now - MONTH_SECONDS * 1000
  const sorted = [...flips].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
  if (!sorted.length) return currentStatus === 'down' ? 0 : 100

  let down = 0
  // Before the first flip in the window, the state was the opposite of it.
  let wasUp = !sorted[0].up
  let from = start
  for (const f of sorted) {
    const t = Math.max(start, Date.parse(f.timestamp))
    if (!wasUp) down += t - from
    wasUp = Boolean(f.up)
    from = t
  }
  if (!wasUp) down += now - from
  const pct = 100 * (1 - down / (now - start))
  return Math.round(pct * 10) / 10
}

// Healthchecks status to "is it fine": grace means a ping is late but not
// yet missing, so it still counts as fine.
export const isOk = (status) => ['up', 'grace', 'new', 'paused'].includes(status)
