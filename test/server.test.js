import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHandler } from '../src/server.js'
import { createCollector } from '../src/collector.js'
import { createUsageStore } from '../src/usage.js'
import { loadConfig } from '../src/config.js'
import { testConfig } from './helpers.js'

const silent = { warn() {}, error() {}, log() {} }

async function setup({ claims = null, feeds = true } = {}) {
  const config = testConfig()
  const usage = createUsageStore(await mkdtemp(join(tmpdir(), 'srv-')))
  const collector = createCollector({ config, gh: { get: async () => { throw new Error('offline') } }, usage, fetchImpl: async () => ({ ok: false }), log: silent })
  if (feeds) collector.rebuild()
  const verifyAccessJwt = async (jwt) => (jwt === 'good' ? claims : null)
  const server = createServer(createHandler({ config, collector, usage, verifyAccessJwt }))
  await new Promise((r) => server.listen(0, r))
  const base = `http://127.0.0.1:${server.address().port}/api/agent-desk/`
  return { server, base, usage, collector }
}

test('public feed for anyone, full feed only with a valid owner token', async (t) => {
  const { server, base } = await setup({ claims: { email: 'seb@example.com' } })
  t.after(() => server.close())
  const anon = await fetch(`${base}feed.json`)
  assert.equal(anon.status, 200)
  assert.equal((await anon.json()).viewer, 'public')
  assert.equal(anon.headers.get('cache-control'), 'no-store')
  assert.equal(anon.headers.get('vary'), 'Cf-Access-Jwt-Assertion')

  const fake = await fetch(`${base}feed.json`, { headers: { 'Cf-Access-Jwt-Assertion': 'forged' } })
  assert.equal((await fake.json()).viewer, 'public')

  const owner = await fetch(`${base}feed.json`, { headers: { 'Cf-Access-Jwt-Assertion': 'good' } })
  assert.equal((await owner.json()).viewer, 'owner')
})

test('someone else signed in through Access still gets the public feed', async (t) => {
  const { server, base } = await setup({ claims: { email: 'friend@example.com' } })
  t.after(() => server.close())
  const res = await fetch(`${base}feed.json`, { headers: { 'Cf-Access-Jwt-Assertion': 'good' } })
  assert.equal((await res.json()).viewer, 'public')
})

test('503 before the first collection', async (t) => {
  const { server, base } = await setup({ feeds: false })
  t.after(() => server.close())
  assert.equal((await fetch(`${base}feed.json`)).status, 503)
  assert.equal((await fetch(`${base}healthz`)).status, 503)
})

test('ingest only for the exporter, and only good reports', async (t) => {
  const { server, base, usage } = await setup({ claims: { common_name: 'client-1.access' } })
  t.after(() => server.close())
  const report = {
    version: 1,
    sentAt: new Date().toISOString(),
    days: [{ date: '2026-12-16', tokens: 5, sessions: 1 }],
    repos: [],
    sessions24h: 1,
    assistant: { active: false, lastActivityAt: null },
    reviewer: { active: false, lastActivityAt: null }
  }
  const post = (body, jwt) => fetch(`${base}ingest`, { method: 'POST', body, headers: jwt ? { 'Cf-Access-Jwt-Assertion': jwt } : {} })

  assert.equal((await post(JSON.stringify(report))).status, 403)
  assert.equal((await post(JSON.stringify(report), 'forged')).status, 403)
  assert.equal((await post('nonsense', 'good')).status, 400)
  const ok = await post(JSON.stringify(report), 'good')
  assert.equal(ok.status, 202)
  assert.equal(usage.get().days[0].tokens, 5)
})

test('the owner cannot post usage, and other paths are 404', async (t) => {
  const { server, base } = await setup({ claims: { email: 'seb@example.com' } })
  t.after(() => server.close())
  assert.equal((await fetch(`${base}ingest`, { method: 'POST', body: '{}', headers: { 'Cf-Access-Jwt-Assertion': 'good' } })).status, 403)
  assert.equal((await fetch(`${base}nope`)).status, 404)
  assert.equal((await fetch(`${base.replace('/api/agent-desk/', '/')}`)).status, 404)
  assert.equal((await fetch(`${base}feed.json`, { method: 'DELETE' })).status, 404)
  const health = await fetch(`${base}healthz`)
  assert.equal(health.status, 200)
})

test('a broken verifier gives a 500, not a crash', async (t) => {
  const config = testConfig()
  const usage = createUsageStore(await mkdtemp(join(tmpdir(), 'srv-')))
  const collector = createCollector({ config, gh: { get: async () => ({}) }, usage, log: silent })
  collector.rebuild()
  const handler = createHandler({ config, collector, usage, verifyAccessJwt: async () => { throw new Error('certs down') } })
  const server = createServer(handler)
  await new Promise((r) => server.listen(0, r))
  t.after(() => server.close())
  const origError = console.error
  console.error = () => {}
  t.after(() => { console.error = origError })
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/agent-desk/feed.json`, { headers: { 'Cf-Access-Jwt-Assertion': 'x' } })
  assert.equal(res.status, 500)
})

test('config reads lists and tokens from the environment', () => {
  const c = loadConfig({
    REPOS: 'a/b, c/d ,',
    GITHUB_TOKENS: 'SebastiaanvanOorschot:github_pat_1,vanoorschot-dev:github_pat_2',
    ACCESS_OWNER_EMAIL: 'Seb@Example.com',
    POLL_SECONDS: '60'
  })
  assert.deepEqual(c.repos, ['a/b', 'c/d'])
  assert.equal(c.githubTokens.sebastiaanvanoorschot, 'github_pat_1')
  assert.equal(c.githubTokens['vanoorschot-dev'], 'github_pat_2')
  assert.equal(c.access.ownerEmail, 'seb@example.com')
  assert.equal(c.pollSeconds, 60)
  assert.equal(c.port, 8080)
  assert.deepEqual(c.paEmails, ['noreply@anthropic.com'])
})
