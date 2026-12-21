// Every few minutes: read GitHub and Healthchecks, then rebuild both feeds.
// A failing source keeps its last good data, so one hiccup doesn't empty
// the page. A GitHub webhook refreshes one repo in between, and every
// rebuild hands the feeds to `onFeeds` (the live stream).

import { readRepo, readThread } from './github.js'
import { readHealth } from './healthchecks.js'
import { assertNoPrivateNames, buildFeed } from './feed.js'

export function createCollector({ config, gh, usage, events, onFeeds = () => {}, fetchImpl = globalThis.fetch, log = console }) {
  const state = { snapshot: null, health: null, feeds: null, lastError: null, lastRunAt: null }
  const repoCache = new Map() // fullName -> last good readRepo result
  const threadCache = new Map() // "repo#number@merged_at" -> thread

  async function readRepos(names, now) {
    const results = await Promise.allSettled(names.map((r) => readRepo(gh, r, config, now)))
    results.forEach((res, i) => {
      const name = names[i]
      if (res.status === 'fulfilled') repoCache.set(name, res.value)
      else log.warn(`agent-desk: ${name}: ${res.reason?.message ?? res.reason}`)
    })
  }

  async function snapshotFromCache() {
    const repos = config.repos.map((r) => repoCache.get(r)).filter(Boolean)

    // The most recently merged pull request becomes the "one task" story.
    const latest = repos
      .filter((r) => r.latestMerged)
      .sort((a, b) => Date.parse(b.latestMerged.merged_at) - Date.parse(a.latestMerged.merged_at))[0]
    let thread = state.snapshot?.thread ?? null
    if (latest) {
      const key = `${latest.repo.fullName}#${latest.latestMerged.number}@${latest.latestMerged.merged_at}`
      if (!threadCache.has(key)) {
        try {
          threadCache.clear()
          threadCache.set(key, await readThread(gh, latest.repo, latest.latestMerged, config, latest.paShas))
        } catch (e) {
          log.warn(`agent-desk: thread: ${e.message}`)
        }
      }
      thread = threadCache.get(key) ?? thread
    }
    return { repos, thread }
  }

  async function run(now = Date.now()) {
    try {
      await readRepos(config.repos, now)
      state.snapshot = await snapshotFromCache()
    } catch (e) {
      state.lastError = e.message
      log.warn(`agent-desk: repos: ${e.message}`)
    }
    try {
      state.health = (await readHealth(config, { fetchImpl, now, log })) ?? state.health
    } catch (e) {
      log.warn(`agent-desk: healthchecks: ${e.message}`)
    }
    rebuild(now)
    state.lastRunAt = new Date(now).toISOString()
  }

  // Reads one watched repo again, for a GitHub webhook. Returns false for a
  // repo we don't watch. GitHub names are case-insensitive.
  async function refreshRepo(fullName, now = Date.now()) {
    const name = config.repos.find((r) => r.toLowerCase() === String(fullName).toLowerCase())
    if (!name) return false
    try {
      await readRepos([name], now)
      state.snapshot = await snapshotFromCache()
    } catch (e) {
      log.warn(`agent-desk: refresh ${name}: ${e.message}`)
    }
    rebuild(now)
    return true
  }

  // Also called right after new usage numbers or an agent event arrive.
  function rebuild(now = Date.now()) {
    const input = { snapshot: state.snapshot, usage: usage.get(), health: state.health, agents: events.view(now), timeZone: config.timeZone, now }
    const owner = buildFeed('owner', input)
    const pub = buildFeed('public', input)
    try {
      assertNoPrivateNames(pub, state.snapshot)
      state.feeds = { owner, public: pub }
      state.lastError = null
    } catch (e) {
      // Keep serving the last safe feeds; say why in the log.
      state.lastError = e.message
      log.error(`agent-desk: ${e.message}; keeping the previous feed`)
      if (state.feeds) state.feeds.owner = owner
    }
    if (state.feeds) onFeeds(state.feeds)
  }

  return { state, run, rebuild, refreshRepo }
}
