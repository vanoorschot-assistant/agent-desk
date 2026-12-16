# Usage report from the exporter (version 1)

The exporter on the agent VM (VM 100) reads Claude Code's session logs,
adds them up, and sends **totals only** — no prompts, no file names, no
text — to:

```
POST https://ops.sebaslive.xyz/api/agent-desk/ingest
CF-Access-Client-Id: <service token id>
CF-Access-Client-Secret: <service token secret>
Content-Type: application/json
```

Cloudflare Access checks the two headers and passes a signed token on to
the service, which accepts the report only if that token belongs to the
exporter's service token (`ACCESS_SERVICE_CLIENT_ID`). Anything else gets
403. Reports larger than 16 KB or with unknown values get 400.

```json
{
  "version": 1,
  "sentAt": "2026-12-16T12:00:00Z",
  "days": [{ "date": "2026-12-16", "tokens": 1234567, "sessions": 3 }],
  "repos": [{ "repo": "vanoorschot-dev/assistant", "tokens": 800000 }],
  "sessions24h": 3,
  "assistant": { "active": true, "lastActivityAt": "2026-12-16T11:59:10Z" },
  "reviewer": { "active": false, "lastActivityAt": "2026-12-16T10:02:00Z" }
}
```

| Field | Rules |
|---|---|
| `days` | at most 31; `date` as `YYYY-MM-DD`; whole numbers ≥ 0 |
| `repos` | at most 50; `owner/name` or `name`, letters, digits, `.`, `_`, `-` |
| `assistant`, `reviewer` | `active` true/false; `lastActivityAt` a time or `null` |

"Active" means a session (or, for the reviewer, a subagent call) wrote to
its log in the last few minutes. The service treats a report older than
5 minutes as "not active", so a stopped exporter shows the desk as idle
instead of busy forever.

The latest report is kept in `/data/usage.json`, so a restart doesn't lose
it. A repo the service doesn't know as public counts as private in the
public feed.
