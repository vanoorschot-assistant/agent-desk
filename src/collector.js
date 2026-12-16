// Every few minutes: read GitHub and Healthchecks, then rebuild both feeds.
// A failing source keeps its last good data, so one hiccup doesn't empty
// the page.

import { readRepo, readThread } from './github.js'
import { readHealth } from './healthchecks.js'
import { assertNoPrivateNames, buildFeed } from './feed.js'

export function createCollector({ config, gh, usage, fetchImpl = globalThis.fetch, log = console }) {
  const state = { snapshot: null, health: null, feeds: null, lastError: null, lastRunAt: null }
  const repoCache = new Map() // fullName -> last good readRepo result
  const threadCache = new Map() // "repo#number@merged_at" -> thread

  async function collectRepos(now) {
    const results = await Promise.allSettled(config.repos.map((r) => readRepo(gh, r, config, now)))
    results.forEach((res, i) => {
      const name = config.repos[i]
      if (res.status === 'fulfilled') repoCache.set(name, res.value)
      else log.warn(`agent-desk: ${name}: ${res.reason?.message ?? res.reason}`)
    })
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
      state.snapshot = await collectRepos(now)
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

  // Also called right after the exporter sends new usage numbers.
  function rebuild(now = Date.now()) {
    const input = { snapshot: state.snapshot, usage: usage.get(), health: state.health, now }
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
  }

  return { state, run, rebuild }
}
