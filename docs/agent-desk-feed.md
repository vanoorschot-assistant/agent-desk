# Agent desk feed (version 1)

The feed this service builds for the agent desk page in HobbyHub. The same
text lives in HobbyHub's `docs/agent-desk-feed.md`; a change to the format
is a change in both repos.

## Two ways to read it

- `GET /api/agent-desk/feed.json` — the feed once (first paint, fallback).
- `GET /api/agent-desk/stream` — the feed live, as Server-Sent Events
  (read it with the browser's `EventSource`):
  - on connect, and again on every change: `event: feed` with `data:` the
    same JSON as `feed.json`, on one line;
  - every 25 s a `: ping` comment line, so Cloudflare doesn't close a quiet
    connection (`EventSource` ignores it);
  - headers `Content-Type: text/event-stream` and `Cache-Control: no-cache`;
  - before the service has collected anything the stream stays open and
    sends the first feed as soon as there is one;
  - an owner stream closes when the Access token behind it expires;
    `EventSource` reconnects by itself and is checked again.

**The server decides what is in it**, for both routes in the same way: on
`sebaslive.xyz` the public feed, with private repo names, task text and
server details already replaced; on `ops.sebaslive.xyz` (behind Cloudflare
Access, with Sebastiaan's account) the full feed. The page never hides
private data itself: whatever reaches the browser can be read in its network
tab.

## Shape

All times are ISO 8601 strings in UTC. Fields marked *owner* are empty or
redacted in the public feed.

| Field | Type | Notes |
|---|---|---|
| `version` | `1` | The page ignores any other version. |
| `viewer` | `"public"` \| `"owner"` | Which feed this is. |
| `generatedAt` | time | |
| `status` | `{ state: "working" \| "idle", text }` | Pill in the header and on the card. |
| `latest` | `{ text, at }` | Last line on the homepage card. |
| `stats` | `{ tasksDone7d, prsMerged7d, waiting, roles, uptime30d }` | Numbers; `uptime30d` in percent, or `null` while unknown (shown as —). |
| `waiting` | `[{ title, meta, at, url, action }]` | *owner*; `[]` in the public feed. |
| `map.pillar` | `{ roles, sessions, working }` | |
| `map.agents` | `[{ id, name, note?, side: "left" \| "right", state, since, status, star? }]` | See "Agents" below. |
| `map.groups` | `[{ side, label, repos: [{ name, agent, tasks: [{ text, status, state }] }] }]` | One group per side. `agent` is an agent `id`; at most 2 tasks per repo are drawn. Private names *owner*. |
| `map.links` | `[{ from, to, kind: "review" }]` | Dashed lines between agents. |
| `activity` | `[{ at, role, who, text }]` | GitHub activity, newest first. `role`: `me`, `pa`, `assistant`, `reviewer`, `builder`, `server`. |
| `recent` | `[{ at, who, text }]` | The last 20 agent events, newest first. See "Recent" below. |
| `usage` | `{ days: [{ date, tokens }], sessions, tokens, splitLabel, split: [{ name, pct }], limits }` | `date` is `YYYY-MM-DD`. Public split shows private repos as one "private repos" line. `limits`: see below. |
| `thread` | `{ title, url \| null, messages: [{ at, role, who, text }] }` | One finished task. Text *owner*. |
| `health` | `[{ name, ok, text }]` | Server tiles. Details *owner*. |

### Agents

| `id` | `state` comes from |
|---|---|
| `assistant`, `worker`, `reviewer` | the agent events from the hooks on the agent VM: working from start to stop |
| `builder` | GitHub Actions runs of the private repos |
| `pa` | always `idle`; `status` says when the PA last committed |
| `me` | always `waiting`; `status` says how many tasks wait |

`state` is one of:

- `working` — started and not stopped yet;
- `idle` — not working;
- `waiting` — Sebastiaan, with tasks waiting for him;
- `stale` — working, but no event for 20 minutes: probably a lost stop
  event, so the page shouldn't look confidently busy (`status` is `stale?`).

`since` is when `state` last changed (for `stale`: 20 minutes after the last
event), or `null` while unknown, e.g. right after a restart.

### Recent

What the agents just did, from their events: `who` is `assistant`,
`worker`, `reviewer` or `doorbell`; `text` is a short line such as
`started working in HobbyHub` or `finished`. In the public feed a private
repo shows as `a private repo`. Names and states only: no prompts, tool
input or file contents ever reach the service.

### Plan limits

`usage.limits` is `{ fiveHour, sevenDay, asOf }`:

- `fiveHour`, `sevenDay`: `{ usedPct, resetsAt }` or `null` while unknown
  (not sent yet, or past its reset time). `usedPct` is 0–100.
- `asOf`: when the agent VM last sent the limits, or `null`.

They come from Claude Code's status line in the agent sessions, so they are
"as of" the last agent session. They are the subscription's limits, so they
most likely include use in the Claude app too (not checked yet).
