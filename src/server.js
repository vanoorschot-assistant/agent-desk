// The agent-desk service. Routes (all under /api/agent-desk/):
//   GET  feed.json  the public feed, or the full feed for Sebastiaan via Access
//   POST ingest     usage numbers from the exporter, via its Access service token
//   GET  healthz    is the service up and has it collected anything
// Everything else: 404.

import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { loadConfig } from './config.js'
import { createAccessVerifier, isExporter, isOwner } from './access.js'
import { createGitHub } from './github.js'
import { createUsageStore, parseUsageReport } from './usage.js'
import { createCollector } from './collector.js'

const PREFIX = '/api/agent-desk/'

function send(res, status, body, extra = {}) {
  const json = typeof body === 'string' ? body : JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extra
  })
  res.end(json)
}

function readBody(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        reject(new Error('body too large'))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export function createHandler({ config, collector, usage, verifyAccessJwt }) {
  return async function handle(req, res) {
    const url = new URL(req.url, 'http://local')
    if (!url.pathname.startsWith(PREFIX)) return send(res, 404, { error: 'not found' })
    const route = url.pathname.slice(PREFIX.length)
    const jwt = req.headers['cf-access-jwt-assertion']

    try {
      if (route === 'feed.json' && req.method === 'GET') {
        const feeds = collector.state.feeds
        if (!feeds) return send(res, 503, { error: 'not collected yet' })
        const claims = jwt ? await verifyAccessJwt(jwt) : null
        // `Vary` so no cache in between hands one person's feed to another.
        return send(res, 200, isOwner(claims, config.access.ownerEmail) ? feeds.owner : feeds.public, {
          Vary: 'Cf-Access-Jwt-Assertion'
        })
      }

      if (route === 'ingest' && req.method === 'POST') {
        const claims = jwt ? await verifyAccessJwt(jwt) : null
        if (!isExporter(claims, config.access.serviceClientId)) return send(res, 403, { error: 'forbidden' })
        let report
        try {
          report = parseUsageReport(await readBody(req))
        } catch (e) {
          return send(res, 400, { error: e.message })
        }
        await usage.save(report)
        collector.rebuild()
        return send(res, 202, { ok: true })
      }

      if (route === 'healthz' && req.method === 'GET') {
        const s = collector.state
        return send(res, s.feeds ? 200 : 503, { ok: Boolean(s.feeds), lastRunAt: s.lastRunAt, error: s.lastError })
      }

      return send(res, 404, { error: 'not found' })
    } catch (e) {
      console.error(`agent-desk: ${req.method} ${url.pathname}: ${e.message}`)
      return send(res, 500, { error: 'internal error' })
    }
  }
}

export async function start(config = loadConfig()) {
  const usage = createUsageStore(config.dataDir)
  await usage.load()
  const gh = createGitHub(config)
  const collector = createCollector({ config, gh, usage })
  const verifyAccessJwt = createAccessVerifier(config.access)

  await collector.run()
  const timer = setInterval(() => void collector.run(), config.pollSeconds * 1000)

  const server = createServer(createHandler({ config, collector, usage, verifyAccessJwt }))
  server.listen(config.port, () => console.log(`agent-desk: listening on ${config.port}, watching ${config.repos.length} repos`))

  const stop = () => {
    clearInterval(timer)
    server.close(() => process.exit(0))
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  return server
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  start().catch((e) => {
    console.error(`agent-desk: could not start: ${e.message}`)
    process.exit(1)
  })
}
