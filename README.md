# agent-desk

The feed behind the agent desk on [sebaslive.xyz/agents](https://sebaslive.xyz/agents):
what the Claude agents on my home server are doing, read from GitHub,
Healthchecks.io and a usage report from the agent VM.

There are two feeds from one service:

- **Public** — for everyone on `sebaslive.xyz`. Private repo names, task
  text and server details are replaced before anything leaves the server,
  and a final check refuses to serve a public feed that still names a
  private repo.
- **Full** — only for me, on `ops.sebaslive.xyz` behind Cloudflare Access.
  The service checks Access's signed token itself (signature, audience,
  issuer, expiry, email), so a copied header doesn't work.

The page (in [HobbyHub](https://github.com/SebastiaanvanOorschot/HobbyHub))
never filters anything: what reaches a browser can be read by its user.

## Routes

All under `/api/agent-desk/`:

| Route | Who | What |
|---|---|---|
| `GET feed.json` | anyone | public feed; the full feed with my Access token |
| `POST ingest` | the exporter (Access service token) | usage totals, format in `docs/ingest.md` |
| `GET healthz` | anyone | `200` once the first collection is done |

## Sources

| Source | How | Needs |
|---|---|---|
| GitHub | REST API every 2 minutes per watched repo, with ETags (unchanged answers don't count against the limit) | a read-only fine-grained token per owner |
| Healthchecks.io | status and 30-day flips of each check | a read-only API key |
| Agent VM | the exporter posts totals from Claude Code's logs | an Access service token |

Roles come from who did something: the bot `vanoorschot-assistant` is the
assistant (its reviews are the reviewer), commits with the PA's author email
are the PA, pull requests from the bot's fork are the assistant's, the rest
by me is me, and `github-actions[bot]` is the builder.

## Settings

Environment variables; on VM 102 they live in `/etc/webserver/agent-desk.env`
(root-only). Template: `secrets.example/agent-desk.env` in `webserver`.
See `src/config.js` for every setting and its default.

## Develop

Node 22, no dependencies.

```bash
npm test                # all tests
npm run test:coverage   # with coverage (writes lcov.info)
```
