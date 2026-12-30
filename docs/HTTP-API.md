# Rex Chat Multi-Session HTTP + SSE API (`v1`)

`rat-service` exposes a multi-session, host-level HTTP + Server-Sent Events (SSE) API for native clients such as **Canal AI** (macOS / iOS / iPadOS) over **Tailscale Serve** (`https://<host>.<tailnet>.ts.net`) or LAN HTTP/HTTPS, without requiring `AF_UNIX` sockets or spawning local binaries on the client.

TypeScript types are defined in [`packages/rat-chat/src/service-types.ts`](../packages/rat-chat/src/service-types.ts) and [`packages/rat-chat/src/owner.ts`](../packages/rat-chat/src/owner.ts).

---

## 1. CLI & Transport

```sh
# Print or rotate the persistent host Bearer token & canal:// pairing URI
rat-service token [--rotate] [--url https://my-mac.tailnet.ts.net]

# Start the live multi-session host service (binds 127.0.0.1:7337 by default)
rat-service start --port 7337 --public-url https://my-mac.tailnet.ts.net

# Start deterministic synthetic demo mode (for App Review & offline UI tests)
rat-service start --port 7337 --demo

# Search every saved chat on this host
rat-service search retry loop
```

Live mode must run inside a Rex terminal block: each session's owner asks Rex to confirm the block it belongs to. Outside one, `POST /v1/sessions` returns `503` with the owner's error. Demo mode has no such requirement.

`--config` must name a `service.json` or a file that does not exist yet. A damaged or unrelated file is an error and is left untouched.

### Tailscale Serve Setup

Bind `rat-service` to loopback (`127.0.0.1:7337`) and expose valid HTTPS via Tailscale Serve:

```sh
rat-service start --port 7337 --public-url https://$(tailscale status --json | jq -r '.Self.DNSName' | sed 's/\.$//')
tailscale serve --bg http://127.0.0.1:7337
```

### Compression

JSON responses of about 1.4 KB or more are sent with `Content-Encoding: gzip` when the request has `Accept-Encoding: gzip`. `URLSession`, browsers and most HTTP libraries send that header and decompress by themselves; with `curl`, pass `--compressed`. Event streams are never compressed.

---

## 2. Authentication

All `/v1/*` REST and SSE endpoints require:

```http
Authorization: Bearer <token>
```

- Verified using constant-time comparison (`crypto.timingSafeEqual`).
- No cookies or browser session state are required (`URLSession`-friendly).
- Token and `host_id` are persisted at `${XDG_DATA_HOME:-~/.local/share}/rat-chat/service.json` (`0600`).
- `rat-service token --rotate` applies to a running service at once: the old token gets `401`, and streams opened with it are closed.
- Pairing URI format: `canal://connect?url=<urlencoded-base-url>&token=<urlencoded-token>`.
- Missing or invalid credentials return `401 Unauthorized` with `{ "error": "..." }`.

---

## 3. Host & Session Discovery

### `GET /v1/health`

Returns host identity, Rex endpoint metadata, and server-configured agent presets (no executable paths are exposed).

**Response `200 OK`:**

```json
{
  "api_version": 1,
  "host_id": "550e8400-e29b-41d4-a716-446655440000",
  "hostname": "mac-studio.local",
  "rex_endpoint": "local://mac-studio.local",
  "presets": [
    { "id": "claude", "label": "Claude Code" },
    { "id": "codex", "label": "Codex" },
    { "id": "agy", "label": "Antigravity (agy)" }
  ],
  "demo": false
}
```

### `GET /v1/sessions`

Discovers all active and recent Rex chat sessions on the host.

**Response `200 OK`:**

```json
{
  "sessions": [
    {
      "id": "chat-a1b2c3d4",
      "name": "Claude Code",
      "cwd": "/Users/andrew/Code/canal",
      "acp_session_id": "acp-123",
      "status": "Ready",
      "blocked": false,
      "pending_permissions": 0,
      "last_activity_at": "2026-12-16T21:00:00.000Z",
      "preview": "Everything is healthy and ready for the next turn.",
      "active": true,
      "location": {
        "endpoint": "http://127.0.0.1:7337",
        "host_id": "550e8400-e29b-41d4-a716-446655440000",
        "session_id": "rex-session-1",
        "block_id": "rex-block-1"
      }
    }
  ]
}
```

### `POST /v1/sessions`

Creates a new Rex chat session from a **server-configured preset** (`preset_id`). Client-supplied `command` or `bin` fields are rejected with `400 Bad Request`.

**Request Body:**

```json
{
  "preset_id": "claude",
  "cwd": "/Users/andrew/Code/canal",
  "name": "Canal Refactor"
}
```

`cwd` must be an absolute path (or start with `~/`) to an existing directory. The response waits until the agent has a session, up to 30 seconds. If the agent does not start, the response is `503` with the owner's error and no session is left behind.

**Response `201 Created`:**

```json
{
  "session": { "...": "SessionSummary" },
  "state": { "...": "ChatStateSnapshot" }
}
```

### `GET /v1/events` *(Host-level SSE)*

Streams lightweight session-list updates (`text/event-stream`) with `: keepalive` comments every 15s:

- `event: session_created` — `data: { "type": "session_created", "session": SessionSummary }`
- `event: session_updated` — `data: { "type": "session_updated", "session": SessionSummary }`
- `event: permission_requested` — `data: { "type": "permission_requested", "session": SessionSummary, "permission": { "turn_id": "...", "permission_id": 1, "title": "..." } }`

Every event carries an SSE `id`, and so does the opening frame. After a lost connection, send the last one back as `Last-Event-ID` to receive the events you missed, in order. The service holds the last 1,024 events. If yours are no longer held, or the service has restarted, you receive the whole list instead:

- `event: resync` — `data: { "type": "resync", "sessions": [SessionSummary] }`. Replace your list with this one.

An event just after a `resync` may repeat what the list already shows.

### `GET /v1/search`

Searches the prompts and replies of every saved chat on the host, including chats whose owner has exited and chats started from the Rex plugin.

| Parameter | Meaning |
| --- | --- |
| `q` | Words and `"quoted phrases"`, at most 200 characters and 8 terms. A turn matches when its prompt and reply together contain all of them. Case is ignored, and a term also matches inside a longer word. |
| `limit` | Sessions to return, 1 to 50 (default 20). |
| `session` | Search only this session, and return up to 50 hits instead of 3. |

**Response `200 OK`:**

```json
{
  "query": "retry loop",
  "results": [
    {
      "session": { "...": "SessionSummary" },
      "matches": 4,
      "hits": [
        { "turn": 12, "field": "reply", "snippet": "…added a retry loop to the client…", "highlights": [[9, 14], [15, 19]] }
      ]
    }
  ],
  "more": false
}
```

The most recently used session comes first, and its newest matching turn first. `matches` counts every matching turn. `turn` is the position in `history`, counted from 0. `highlights` are `[start, end)` pairs in UTF-16 units. `more` is `true` when older sessions match as well. A turn appears once it is complete. Searching does not contact any owner, so `session` shows its last known status. A `400` explains an invalid parameter.

From a terminal, `rat-service search <words...>` searches the same chats without a running service. Add `--json` for scripts.

### `GET /v1/sessions/:id/history`

Returns completed turns, whether or not the session's owner is running. Without `before` you get the newest ones; pass the last response's `from` as `before` to go further back. `limit` is 1 to 200 (default 50). A page of very long turns can be shorter than `limit`; you have reached the start when `from` is `0`.

```json
{ "from": 20, "total": 70, "turns": [{ "prompt": "...", "reply": "..." }] }
```

### `POST /v1/sessions/:id/resume`

Brings back a session whose owner has exited, for example after a crash or a reboot. The service restarts the agent that was saved with the session and restores the same agent session. It takes no body, so a client cannot choose what runs. Any chat on the host can be resumed, including one found with `/v1/search`.

The response waits until the agent is ready, up to 30 seconds. If the owner is already running, nothing is started. Requests made at the same time share one start.

| Response | Meaning |
| --- | --- |
| `200` | `{ "session": SessionSummary, "state": ChatStateSnapshot }`. Open streams recover by themselves. |
| `404` | There is no such session. |
| `409` | The session was never saved, so there is nothing to resume. |
| `503` | The owner did not start, or it is running but does not answer. `error` gives the reason, and the session is kept. |

If the owner was killed while a turn was running, that turn is kept with the reply `[This turn was interrupted before its reply was saved. …]`. Its message is never sent again, because the agent may have acted on it. The owner refuses to resume a session that belongs to another Rex session ("Rex origin differs from the saved binding"). Its history stays readable.

---

## 4. Per-Session State, Streaming & Controls

All per-session endpoints preserve the `ChatStateSnapshot` schema and optimistic `revision` concurrency model:

```json
{
  "session": "acp-123",
  "capabilities": { "image": true, "embeddedContext": true },
  "status": "Ready",
  "blocked": false,
  "history": [{ "prompt": "...", "reply": "..." }],
  "pending": null,
  "pending_files": 0,
  "turn": {
    "id": "turn-1",
    "active": true,
    "stopping": false,
    "stop_reason": null,
    "error": null,
    "cursor": 2,
    "dropped": false,
    "events": [{ "kind": "assistant_text", "text": "..." }],
    "permissions": []
  },
  "offers": [
    {
      "turn_id": "turn-1",
      "permission_id": 1,
      "option_id": "allow_once",
      "label": "Allow once",
      "kind": "allow_once",
      "title": "Run tests: bun test"
    }
  ],
  "revision": 3,
  "submission": "complete"
}
```

| Endpoint | Request Body | Responses |
| --- | --- | --- |
| `GET /v1/sessions/:id/state` | — | `200` `ChatStateSnapshot`, `404`, `503` |
| `GET /v1/sessions/:id/events` | — | `200` SSE (`event: state` + `: keepalive` every 15s), `404` |
| `GET /v1/sessions/:id/events?delta=1` | — | `200` SSE (`event: delta`, see below), `404` |
| `POST /v1/sessions/:id/send` | `{ "text": "...", "attachments": [...], "revision": 3 }` *(optional `revision`)* | `202` `ChatStateSnapshot`, `400`, `409`, `503` |
| `POST /v1/sessions/:id/permission` | `{ "turn_id": "...", "permission_id": 1, "option_id": "allow_once", "revision": 4 }` | `202` `ChatStateSnapshot`, `400`, `409` (stale revision / expired turn / invalid offer), `503` |
| `POST /v1/sessions/:id/stop` | `{ "turn_id": "...", "revision": 4 }` | `202` `ChatStateSnapshot`, `400`, `409` (stale revision / expired turn), `503` |

`text` is limited to 64 KiB of UTF-8; longer text is a `400` and nothing is sent.

A turn has no overall time limit. An agent that sends nothing for 30 minutes (`RAT_TURN_IDLE_SECS` on the owner overrides this) while no permission request is waiting is shut down. That turn's `reply` keeps what the agent had said, followed by `[The agent stopped responding, …]`. An agent that exits during a turn leaves `[The agent stopped before finishing this turn. …]`, and an error it returns for a prompt leaves `[The agent reported an error: …]`. The session stays usable in all three cases, and the next message starts the agent again if needed.

`turn.events` always holds the whole reply so far. The owner queues the last 128 events; older reply text arrives as one `assistant_text` event and older tool calls as one `tool_call` each. `dropped` is `true` when older thoughts or other rich content could not be kept. `history` lists the earlier turns even while a turn is running.

If the session's owner process exits, open streams receive a final state with the turn inactive and a `status` starting with "Owner disconnected". The stream stays open and recovers when the owner is resumed, which `POST /v1/sessions/:id/resume` does.

Each item in `attachments` (at most 8) is one of:

| Shape | Meaning |
| --- | --- |
| `{ "type": "reference", "path": "src/main.ts" }` | A file on the service host, sent to the agent as a link. `path` is an absolute path, a `~/` path, a `file://` URI, or a path relative to the session's working directory. It must name an existing file. |
| `{ "type": "text", "name": "notes.md", "text": "..." }` | Text embedded in the prompt. |
| `{ "type": "image", "mimeType": "image/png", "data": "<base64>" }` | A PNG or JPEG image. |

The service converts these to the owner's `resource_link`, `resource` and `image` forms, which are also accepted as-is. An item it cannot convert (unknown `type`, missing file, or a relative path when the working directory is unknown) is a `400` and nothing is sent to the agent.

### Delta streams

`event: state` repeats the whole history on every change. For a long chat or a slow link, add `?delta=1`: each `event: delta` then carries only what changed since the frame before it. It is a `ChatStateSnapshot` with these differences:

| Field | Meaning |
| --- | --- |
| `history_from` | Keep your first `history_from` turns and replace the rest with `history`. |
| `turn.events_from` | Keep the first `events_from` events you hold for this `turn.id` and replace the rest with `turn.events`. |
| `turn.append_text` | If present, first append this to the `text` of the last event you kept. |

All other fields are complete in every frame. Neighbouring `assistant_text` events are joined into one, so a streaming reply is a series of short `append_text` frames:

```json
{ "...": "...", "history_from": 20, "history": [], "turn": { "id": "turn-1", "events_from": 1, "append_text": "next words", "events": [], "...": "..." } }
```

Each frame has an SSE `id` that names the history you hold. To resume, keep that history and send the id as `Last-Event-ID`: the first frame then skips the turns you have, even after a service restart. If the id no longer matches, `history_from` is `0` and the same rules rebuild everything. `applyStateDelta` in [`packages/rat-chat/src/state-delta.ts`](../packages/rat-chat/src/state-delta.ts) is the reference implementation.
