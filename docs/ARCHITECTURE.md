# Rex Chat Architecture Guide

This document describes the end-to-end architecture of `rex-chat` across its web frontend (`rat-chat-web`), local CLI and loopback HTTP/SSE bridge (`rat-chat`), Rust ACP session owner (`rat-rex-owner`), multi-session remote host service (`rat-service`), live TUI mirror (`RexTerminalMirrorTransport`), and Rex Lua plugin (`rex/rat_pane.lua`).

For installation, CLI flags, and endpoint payloads, see the companion docs:
- [docs/PIXEL_CHAT.md](PIXEL_CHAT.md) — PixelGUI setup, Amber install, Live TUI Mirror usage, and Lua options.
- [docs/HTTP-API.md](HTTP-API.md) — `rat-service` `/v1/*` REST + SSE reference and Tailscale Serve setup.
- [docs/NATIVE-ACP.md](NATIVE-ACP.md) — Native macOS `Rat.app` configuration and environment variables.

---

## 1. Component Topology

`rex-chat` decouples **session ownership** from **UI presentation** so closing, reloading, or detaching a chat view never interrupts a running coding agent. Three presentation surfaces share the same underlying state model (`ChatStateSnapshot`):

```mermaid
flowchart LR
    subgraph Rex["Rex Terminal Host"]
        Lua["Rex Lua Plugin (init.lua -> rex/rat_pane.lua)"]
        TuiPane["Live TUI Agent Pane (claude, codex, opencode, ...)"]
    end

    subgraph PixelHost["Local PixelGUI Panel / Split"]
        Pixel["PixelGUI WebView Host (pixel-app.tsx)"]
        Web["rat-chat-web (React 19 + AI Elements + Liquid Glass)"]
    end

    subgraph Bridge["rat-chat (Bun Binary)"]
        Cli["CLI Orchestrator (cli.ts)"]
        AcpBridge["ACP Loopback Bridge (server.ts + OwnerSessionController)"]
        MirrorBridge["TUI Mirror Bridge (tui-mirror.ts + mirror-parser.ts)"]
        MirrorTx["RexTerminalMirrorTransport (mirror-transport.ts)"]
        OwnerCli["OwnerClient (owner.ts)"]
    end

    subgraph Owner["rat-rex-owner (Rust Binary)"]
        Sock["Unix Socket Server (state-dir/sock, 0700)"]
        Journal["Durable Journal & Launch State (journal, launch.json, owner.lock)"]
        AcpAgent["StdioAcp Child Process (ACP v1 JSON-RPC)"]
    end

    subgraph Service["rat-service (Bun Binary)"]
        SvcHttp["Multi-Session /v1/* HTTP+SSE (service.ts + service-sse.ts)"]
        SvcOps["Auth / Presets / Scanner / Spawner (service-*.ts)"]
    end

    Remote["Remote Native Clients (e.g. Canal AI over Tailscale Serve)"]
    MacApp["Native macOS Rat.app (Sources/Rat + Sources/RatCore)"]

    Lua -- "session.new_layer / new_split" --> Cli
    Cli -- "RAT_BRIDGE_URL (env)" --> Pixel
    Pixel --> Web

    Web -- "HTTP /api/* + SSE /api/events (127.0.0.1)" --> AcpBridge
    Web -- "HTTP /api/* + SSE /api/events (127.0.0.1)" --> MirrorBridge

    AcpBridge --> OwnerCli
    OwnerCli -- "AF_UNIX JSON half-close" --> Sock
    Sock --> Journal
    Sock --> AcpAgent

    MirrorBridge --> MirrorTx
    MirrorTx -- "rex capture / api call / send-key" --> TuiPane

    Remote -- "HTTPS /v1/* (Bearer token)" --> SvcHttp
    SvcHttp --> SvcOps
    SvcHttp -- "OwnerSessionController -> OwnerClient" --> Sock

    MacApp -- "AF_UNIX JSON half-close" --> Sock
```

### Runtime Binaries and Packages

| Artifact | Source Path | Runtime | Responsibility |
| --- | --- | --- | --- |
| `rat-chat-web` | `packages/rat-chat-web/` | Browser / WebView (React 19, Tailwind v4) | Renders conversation turns, streamed markdown/thoughts, tool diffs, permission approval cards, composer attachments, and offline reconnect banners. |
| `rat-chat` (`rex-chat`) | `packages/rat-chat/src/cli.ts` | Bun compiled binary | Local CLI, detached owner launcher, single-session loopback HTTP/SSE bridge (ACP or TUI mirror), embedded static asset server, and PixelGUI WebView host spawner. |
| `pixel-app.cjs` | `packages/rat-chat/src/pixel-app.tsx` | Electron (`@zenbu-labs/pixel`) | Thin React root that extracts terminal colors, constructs the WebView URL, enforces `onOpenWindow="deny"`, and binds `Ctrl+Q` / quit lifecycle. |
| `rat-service` | `packages/rat-chat/src/service-cli.ts` | Bun compiled binary | Multi-session `/v1/*` HTTP+SSE host daemon for remote clients, with persistent Bearer auth, preset allowlist, session discovery, owner spawning, and `--demo` mode. |
| `rat-rex-owner` | `rust/rat-core/src/bin/rat-rex-owner.rs` | Rust native binary | Detached per-session ACP v1 supervisor owning the `StdioAcp` child, private `0700` state directory, Rex origin binding, durable turn journal, and live interaction buffer. |
| Rex Lua plugin | `init.lua`, `rex/rat.lua`, `rex/rex-chat.lua`, `rex/rat_pane.lua` | Rex embedded Lua | Discovers live/saved ACP sessions and TUI agent panes across all Rex sessions, registers `rex_chat*` actions, and spawns PixelGUI panels/splits. |
| `Rat.app` (macOS) | `Sources/Rat/`, `Sources/RatCore/` | Swift / SwiftUI (macOS 14+) | Standalone macOS desktop client speaking directly to `rat-rex-owner`'s Unix socket (`OwnerClient.swift` / `OwnerSocket.swift`). |

---

## 2. Subsystems in Detail

### 2.1 `rat-chat` CLI and PixelGUI Host (`packages/rat-chat/src/cli.ts`)

`cli.ts` parses subcommands before splitting on `--` so flags intended for an ACP agent (such as `-h` or `--version`) are never interpreted by `rat-chat`:

- **`new <state-dir> [--owner <bin>] [--session-id <id>] [--origin-block <id>] [--transparent] [--theme <name>] [-- <agent> ...]`** — Calls `ensureOwnerReady`: tries `owner.discover()` first; if no owner is listening (and the error is not a timeout on a busy owner), spawns a detached `rat-rex-owner` using `resume` if `hasSavedSession(stateDir)` (`launch.json` + `journal`), `attach <session-id> <agent...>` when `--session-id` is set, or `create <agent...>`.
- **`open <state-dir>` / `resume <state-dir>`** — `ensureOwnerOpenOrResume` connects to an active owner or spawns `rat-rex-owner <state-dir> resume` when a saved session exists (`resume` forces a resume check; `open` prefers an already-running socket).
- **`serve <state-dir>`** — Starts `startBridgeServer` and prints `{ url, token, port }` JSON to stdout without launching PixelGUI.
- **`mirror --session <sid> --block <bid> [--agent <name>] [--cwd <dir>] [--serve-only]`** — Instantiates `RexTerminalMirrorTransport` and `startMirrorBridgeServer`, optionally printing bridge JSON when `--serve-only` is passed.
- **`setup`** — Installs `@zenbu-labs/pixel` and its Electron binary into `${XDG_DATA_HOME:-~/.local/share}/rex-pixel` using a local `.tmp` directory inside the install target.

#### Asset Embedding and PixelGUI Launch

At build time (`packages/rat-chat/scripts/build.ts`), `packages/rat-chat-web/dist` and `dist/pixel-app.cjs` are compiled into `packages/rat-chat/src/assets.generated.ts`:

- **`createAssetResolver()` (`packages/rat-chat/src/assets.ts`)** serves from `GENERATED_ASSETS` when embedded in the standalone binary, falling back to `packages/rat-chat-web/dist` on disk during development (with path traversal and `fs.realpathSync` boundary enforcement).
- **`resolvePixelAppEntry()` (`cli.ts`)** looks for `pixel-app.cjs` / `pixel-app.js` next to `process.execPath` or `dist/`; if only the embedded string exists, it atomically materializes it to `${XDG_CACHE_HOME:-~/.cache}/rex-chat/pixel-app-<sha256-16>.cjs`.
- **`runPixelHost()` (`cli.ts`)** resolves the `@zenbu-labs/pixel` package (`PIXEL_PACKAGE_DIR`, upward `node_modules` walk, `~/.local/share/rex-pixel`, legacy `~/.local/share/rat-chat/pixel`, global Bun/Homebrew) and spawns either `<bun|node> <pixel/dist/bin.js> <entry>` or `<electronBin> <pixel/dist/bootstrap.js> <entry>`, stripping `ELECTRON_RUN_AS_NODE`.
- **`pixel-app.tsx` + `pixel-theme.ts`** reads `RAT_BRIDGE_URL`, `RAT_TRANSPARENT`, and `RAT_THEME`, converts `root.info?.colors` via `makeTheme` into a base64url-encoded `terminalTheme` query parameter (plus optional `themePreset`), and renders `<WebView src={src} autoFocus clipboardRead onOpenWindow="deny" />`.
- Signal handlers (`SIGINT`, `SIGTERM`, `SIGHUP`) call `stopGui()` (`SIGTERM` to the PixelGUI child) and `bridge.stop(true)` cleanly; closing the bridge never terminates the detached `rat-rex-owner`.

---

### 2.2 `rat-rex-owner` and `OwnerClient` (`rust/rat-core/src/bin/rat-rex-owner.rs`, `packages/rat-chat/src/owner.ts`)

`rat-rex-owner` is the single-writer owner of one ACP conversation.

#### State Directory Layout (`0700`)

| File | Mode | Purpose |
| --- | --- | --- |
| `owner.lock` | `0600` | Advisory exclusive file lock (`File::try_lock`) ensuring at most one owner per directory. |
| `sock` | Unix socket | Local IPC listener; stale socket files are removed on bind and unlinked via `Drop` on exit. |
| `launch.json` | `0600` | Persisted `{ cwd, agent, args }` written with `create_new(true)` + `sync_all()` so `resume` always restarts the exact original executable and working directory. |
| `journal` | Durable log | Append-only turn history and Rex origin binding (`RexOrigin { host, session, pane }`). |
| `owner.stderr.log` | `0600` | Captured stderr from detached owner startup (`cli.ts` / `service-spawner.ts`), surfaced on startup errors or timeout. |
| `meta.json` | `0600` | Written by `rat-service` (`service-scanner.ts`) with `{ name, cwd, preset_id, created_at }` for offline session listings. |

#### Rex Origin Verification

On startup (`Location::current()`), `rat-rex-owner` requires `REX_BLOCK` (prefixed with `block:`) and optionally `REX_SERVER` (must start with `unix://`). It executes `rex --autostart=false --timeout 3s [-S <endpoint>] whoami --json` and validates that Rex confirms the exact `block_id`, a `unix://` `endpoint`, a `session:` `session_id`, and a non-empty `host_id`. When launched from a separate chat panel, `RAT_ORIGIN_BLOCK` (set via `--origin-block`) overrides `location.block_id` so the journal binds to the originating terminal block.

#### Unix Socket Wire Protocol

Every request opens a new `AF_UNIX` connection to `<state-dir>/sock`, writes one JSON object, half-closes the write side (`socket.end(payload)` / `Shutdown::Write`), and reads one JSON envelope (`{ "result": ... }` or `{ "error": "..." }`) until EOF.

| Op | Request Fields | Behavior & Limits |
| --- | --- | --- |
| `discover` | *(none)* | Returns `{ version: 1, rex, acp_session_id, prompt_capabilities }`. Read-only; `OwnerClient.discover()` retries up to 3 times (100 ms backoff) on transient errors when `!err.gone`. |
| `replay` | `cursor`, `rich?`, `limit?` | Calls `settle_history()` (waits up to `SETTLE_LIMIT = 2s` for a just-finished turn to finish journaling), then paginates `turns`, `cursor`, and `more`. Page size cap: `4 MiB` plain (`PLAIN_REPLAY_PAGE_BYTES`), `12 MiB` rich (`REPLAY_PAGE_BYTES`, `limit` clamped `1..=32`). |
| `submit` | `text`, `attachments?` | Acquires `submission.try_lock()` (returns `"Rat owner is busy"` if contended) and `session.lock()`. Auto-restores a dead agent via `session.restore_agent()` *before* journaling so no unresolved turn is created. Holds the connection open with no wall-clock limit (`SUBMIT_TIMEOUT_MS = 0`) until the turn finishes, cancels, or hits idle timeout (`30 min` default via `RAT_TURN_IDLE_SECS`; `120s` after `session/cancel`). |
| `events` | `turn_id?`, `cursor` | Returns `{ turn: TurnSnapshot \| null }` from `Interaction::snapshot` without blocking on `session.lock()`, enabling live progress reads while `submit` is in flight. |
| `select_permission` | `turn_id`, `permission_id`, `option_id` | Queues a decision onto the waiting ACP `RequestPermissionRequest` responder; returns `{ queued: true }`. |
| `stop` | `turn_id` | Queues an ACP `session/cancel` notification for the active turn; returns `{ queued: true }`. |

**Wire guards and limits:**
- `OwnerClient`: `STANDARD_REQUEST_LIMIT = 64 KiB`, `RICH_REQUEST_LIMIT = 2 MiB` (used for `submit`), `RESPONSE_LIMIT = 8 MiB`, `DEFAULT_TIMEOUT_MS = 5_000 ms`, `SUBMIT_TIMEOUT_MS = 0`.
- `rat-rex-owner`: `MAX_REQUEST = 2 MiB`, `REQUEST_DEADLINE = 10s` per read, `2s` socket write timeout, max `16` concurrent clients (`ClientPermit` atomic counter; excess clients receive `{"error":"Too many Rat clients"}`), and `linger()` (`100 ms` drain after `Shutdown::Write`) so early refusals never trigger a TCP/socket RST before the client reads the error JSON.
- `deny_unknown_fields` is enforced on both `Request` and `Attachment` (`resource_link`, `resource`, `image`). `packages/rat-chat/src/attachments.ts` (`toOwnerAttachments`) translates composer shapes (`reference`, `text`, `image`) into exact owner wire shapes, verifies file existence and UTF-8 well-formedness, and escapes `file://` URIs before anything reaches the owner.

#### `OwnerSessionController` State Machine (`packages/rat-chat/src/session-controller.ts`)

Both the single-session ACP bridge (`server.ts`) and `rat-service` (`service.ts`) share `OwnerSessionController` to manage one owner connection:

- **Coalesced polling (`sync()`)**: Uses a `syncInFlight` promise so concurrent `GET /api/state`, SSE polls, and mutation pre-checks share one round-trip. Reads the live turn through `LiveTurnReader`, updates `turn` and `status` (`settledStatus`), and drains paginated `owner.replay()` once a turn completes.
- **Incremental live turn (`live-turn.ts`)**: `LiveTurnReader` holds the latest turn and asks only for what was added (`events` with `turn_id` and `cursor`), so a poll costs the same however long the reply is, and a finished turn is not sent again. Each event moves the cursor by one, so a reply whose event count does not match its cursor is not trusted. That, `dropped`, a refused turn ID, or more than `MAX_ADDED_EVENTS` (256) added events leads to a full read at cursor zero. So does a turn that last moved by more than the 128 events the owner queues, since the owner would send all of it anyway.
- **Early history during an active turn**: If a client attaches while a long turn is already running, `sync()` runs one best-effort `loadHistory({ timeoutMs: EARLY_HISTORY_TIMEOUT_MS })` (1,000 ms) per turn ID so prior conversation turns display immediately without blocking live updates.
- **Optimistic concurrency (`revision`)**: Every mutation (`send`, `permission`, `stop`) increments `revision`. On the loopback bridge (`requireRevision: true`), stale or missing `revision` returns `409 Conflict`; on `/v1/sessions/:id/send`, `revision` is optional unless supplied (still required for `permission` and `stop`).
- **Pre-send vs. uncertain failures**: Prompt text is validated locally (`MAX_PROMPT_BYTES = 64 KiB`, no NUL, `isWellFormed()`, max 8 attachments) before marking `pending`. If `owner.submit()` fails with an error in `PRE_SEND_ERRORS` or `undeliveredReason()` (`limit` or socket `gone`), `submission` is marked `"rejected"` and the composer remains usable. Any other transport/protocol failure marks `submission = "uncertain"` and sets `blocked = true` so a user cannot accidentally double-send an ambiguous prompt.
- **Control deduplication (`controlsSent`)**: Tracks `${turnId}:${permissionId}` and `${turnId}:stop` to reject duplicate clicks with `409`; deletes the key if the owner fails to confirm `queued: true` so the user can retry safely.
- **Disconnect and recovery**: When `owner.events()` throws a `transport` error with `err.gone`, `endDisconnectedTurn()` marks the active turn inactive with `"Owner disconnected"`, sets `status = DISCONNECTED_STATUS`, and keeps SSE streams open. Once a resumed owner binds `sock`, the next `sync()` re-runs `discover()`, clears `disconnected`/`blocked`, and replays the journal.

---

### 2.3 Single-Session Loopback Bridge (`packages/rat-chat/src/server.ts`, `http.ts`)

`startBridgeServer()` binds `Bun.serve` on `127.0.0.1` (default port `0`, `idleTimeout: 255`, `maxRequestBodySize: 2 MiB`, `development: false`) and serves both the web app and the bridge API:

| Method & Path | Auth Mode | Body Limit | Purpose |
| --- | --- | --- | --- |
| `GET /` | `?token=` or `X-Rat-Token` or `rat_panel` cookie | — | Serves `index.html` and sets `rat_panel` `HttpOnly` cookie. |
| `GET /<asset>` | Static asset (same-origin) | — | Serves embedded/dist JS, CSS, fonts, images (`204` for `/favicon.ico`). |
| `GET /api/state` | Token + `X-Rat-Panel: 1` | — | Runs `controller.sync()` and returns full `ChatStateSnapshot`. |
| `GET /api/events` | `?token=` or token cookie/header | — | Opens delta-compressed SSE stream (`createBridgeSseResponse`). |
| `POST /api/send` | Token + `X-Rat-Panel: 1` | `2 MiB` | Validates `revision`, text, and attachments; kicks off async `owner.submit()` and returns `202` snapshot. |
| `POST /api/permission` | Token + `X-Rat-Panel: 1` | `64 KiB` | Validates `revision` and live offer; queues `select_permission` and returns `202` snapshot. |
| `POST /api/stop` | Token + `X-Rat-Panel: 1` | `64 KiB` | Validates `revision` and live turn; queues `stop` and returns `202` snapshot. |
| `POST /api/focus` | Token + `X-Rat-Panel: 1` | — | Runs `rex --autostart=false --timeout 3s [-S <endpoint>] focus -s <session_id> <block_id>` (5s timeout). |

---

### 2.4 Multi-Session Remote Service (`rat-service`, `packages/rat-chat/src/service*.ts`)

`rat-service` (`startChatService()` in `service.ts`) scales the same `OwnerSessionController` architecture across an entire host for remote native clients (e.g., Canal AI over Tailscale Serve). Its responsibilities are split into focused modules:

- **`service-cli.ts`**: CLI entry (`start`, `token [--rotate]`, `--host`, `--port` [default `7337`], `--sessions-dir`, `--owner`, `--presets`, `--config`, `--public-url`, `--demo`). Prints JSON startup metadata including the `canal://connect?url=...&token=...` pairing URI.
- **`service-auth.ts`**: Manages `${XDG_DATA_HOME:-~/.local/share}/rat-chat/service.json` (`{ host_id, token }`, `0600` atomic write-and-rename), `authorizeBearer()` (`Authorization: Bearer <token>` with constant-time compare), `rotateServiceToken()`, and `watchServiceToken()` (stat-based `ino:mtimeMs:size` live reload so `rat-service token --rotate` takes effect immediately in an already-running daemon).
- **`service-presets.ts`**: Discovers installed host agents from `BUILTIN_PRESETS` (10 presets: `agy`, `claude`, `codex`, `pi`, `opencode`, `copilot`, `kiro`, `vibe`, `cursor`, `qwen`) or loads a validated JSON array via `--presets <file>`. `toPublicPresets()` strips executable paths before returning presets in `GET /v1/health`.
- **`service-scanner.ts`**: Scans `sessionsDir` (`${XDG_DATA_HOME:-~/.local/share}/rat-chat/sessions`) for subdirectories containing `sock` or `meta.json`:
  - Deduplicates overlapping calls via `refreshInFlight`.
  - Bounds concurrent owner probes to 8 workers (`mapWithConcurrency(ids, 8, ...)`) and waits at most `OWNER_PROBE_TIMEOUT_MS = 1_500 ms` for each (`settleWithin`). An owner that misses this once holds up no later list: the list shows what is known, and the probe goes on in the background until the owner answers in time again.
  - Keeps at most one probe per session. An owner opens its socket before its agent starts, so the probe of a new owner waits up to `OWNER_READY_TIMEOUT_MS = 30_000 ms` and the session appears as soon as its agent is ready.
  - `findController(id)` asks only the owner of the session being opened, not every owner on the host.
  - Caches `meta.json` by `mtimeMs`/`size`, prunes deleted directories and disposes their controllers, skips IDs currently in `creating`, and emits offline `SessionSummary` entries for saved sessions without a live socket.
  - A background timer (`hostPollMs = 1_000 ms`) refreshes sessions whenever at least one client is listening on `/v1/events`.
- **`service-spawner.ts`**: Handles `POST /v1/sessions` by creating a `chat-<uuid8>` state directory (`0700`), writing `meta.json`, spawning detached `rat-rex-owner <stateDir> create <preset.command...>`, and racing `owner.discover()` (50 ms polling) against child `error`/`exit` up to `ownerStartTimeoutMs` (30s). On failure, kills the child, disposes the controller, and removes `stateDir` so no orphan session remains.
- **`service-resume.ts`**: Handles `POST /v1/sessions/:id/resume` by running `rat-rex-owner <stateDir> resume` when no owner is listening. Concurrent requests share one start, and an owner that `rat-chat` started at the same moment is used instead. `RAT_ORIGIN_BLOCK` is set to the block in the journal header, so the service may run in another pane of the same Rex session. A failure never removes the session.
- **`service-sse.ts`**: Implements `serveHostEvents` (`/v1/events`) and `serveSessionEvents` (`/v1/sessions/:id/events`) with keepalives, backpressure handling, and token-rotation eviction.
- **`host-event-log.ts`**: Holds the last 1,024 host events. Each `/v1/events` stream keeps only a position in it, so a full client queue delays events instead of losing them, and `Last-Event-ID` resumes after a disconnect.
- **`state-delta.ts`**: Encodes `/v1/sessions/:id/events?delta=1` frames relative to the previous frame, with history ids that survive a service restart.
- **`service-history.ts`**: Serves `/v1/search` and `/v1/sessions/:id/history` from the journals on disk, so neither depends on a running owner. `history-search.ts` matches and builds snippets, and `search-cli.ts` is the `rat-service search` command.
- **`journal.ts`**: `JournalStore` reads owner journals without locking them. A complete turn never changes, so each read continues where the last one stopped. At most 64 Mi characters stay in memory.
- **`demo-session.ts`**: Provides `DEMO_PRESETS` and `DemoSessionController` for `--demo` mode (deterministic synthetic streaming, tool approvals, and cancellation with no Rex or ACP dependencies).

---

### 2.5 Live TUI Mirror (`packages/rat-chat/src/tui-mirror.ts`, `mirror-transport.ts`, `mirror-parser.ts`)

Live TUI Mirror lets `rat-chat-web` drive an already-running terminal coding agent pane without an ACP adapter, exposing the exact same `/api/state`, `/api/events`, `/api/send`, `/api/stop`, and `/api/focus` contract as `server.ts`.

#### `RexTerminalMirrorTransport` (`mirror-transport.ts`)

Implements `MirrorTransport` by shelling out to the resolved `rex` CLI (including macOS `Rex Server.app/Contents/MacOS/rex` fallback) with a 5s process timeout (2s for metadata RPCs):

| Method | Rex CLI Invocation | Purpose |
| --- | --- | --- |
| `readTranscript()` | Parallel `Promise.allSettled` of: (1) `rex capture -s <sid> -b <bid> --trim --unwrap`, (2) `rex api call block.method` (`com.superlogical.terminal`, `title`), (3) `rex api call block.method` (`com.superlogical.terminal`, `program_status`) | Captures unwrapped pane text, live terminal title, and busy indicator (`/working\|running\|busy\|thinking/i`). Returns `null` if capture fails. |
| `paste(text)` | `rex api call --session <sid> block.event -` with `{ type: "paste", payload: { text } }` | Injects bracketed paste payload via stdin (avoids argv exposure and shell escaping). |
| `pressEnter()` | `rex send-key -s <sid> -b <bid> enter` | Submits pasted prompt after `enterDelayMs` (`60 ms` default). |
| `sendInterrupt()` | `rex send-key -s <sid> -b <bid> ctrl+c` | Interrupts a running TUI agent turn. |
| `focusTarget()` | `rex api call --session <sid> session.focus_block -` | Focuses the mirrored Rex terminal block. |

#### Capture Parsing and Input Sanitization (`mirror-parser.ts`)

- **`stripAnsi(text)`**: Strips OSC/DCS/SOS/PM/APC string sequences (up to BEL, ST, or truncated EOF), CSI sequences, and 2-byte/lone ESC sequences—handling captures that end mid-escape.
- **`trimTrailingBlanks(text)`**: Linear-time trailing whitespace scan (avoiding quadratic regex backtracking on long whitespace runs).
- **`parseTerminalCaptureToHistory(rawText)`**: Normalizes line endings, strips ANSI, and splits lines matching `PROMPT_LINE_RE` (`/^(?:❯|›|>|You:|User:)\s+(.+)$/`) into `ReplayTurn[]`. If the final prompt marker has no reply lines yet, emits it as `trailingUserPrompt` (setting `pending` + `turnActive = true`). When no prompt markers exist, wraps the capture in a single `{ prompt: "(terminal)", reply }` turn.
- **`sanitizeMirrorText(text)`**: Normalizes CRLF/CR to LF, strips C0/DEL/C1 control characters (`[\x00-\x08\x0b-\x1f\x7f-\x9f]`), and trims trailing blanks before pasting into the PTY.

#### Ordering and Race Protection (`tui-mirror.ts`)

Because terminal scraping and keystroke injection are asynchronous and non-atomic, `startMirrorBridgeServer()` enforces three invariants:
1. **Serialized `typing` queue**: Every `POST /api/send` chains `paste(clean)` → `enterDelayMs` (60 ms) → `pressEnter()` onto a single `typing` promise. `POST /api/stop` increments `stops` and `await typing` before sending `ctrl+c`, aborting an in-flight paste *before* `pressEnter()` runs.
2. **Epoch counter (`inputs`)**: Incremented on every send and stop; if `inputs !== inputsBefore` when `readTranscript()` resolves, the stale capture is discarded so an earlier screen snapshot cannot clear a newly sent `pending` prompt.
3. **Baseline capture diff (`localSentBaselineCapture`)**: Keeps `pending` active while `transcript.rawText === localSentBaselineCapture`, transitioning to `submission = "complete"` once the terminal output changes and no `trailingUserPrompt` remains. If `readTranscript()` returns `null`, transitions cleanly to `MIRROR_UNAVAILABLE_STATUS` (`"Cannot read the TUI pane. It may be closed."`).

---

## 3. Security Model

### 3.1 Loopback Bridge (`rat-chat` <-> `rat-chat-web`)

The bridge is bound exclusively to `127.0.0.1` with `development: false` and protected by defense-in-depth against other local processes, cross-origin browser pages, and CSRF:

1. **Per-run 256-bit secret without argv exposure**
   - `startBridgeServer` / `startMirrorBridgeServer` mints `crypto.randomBytes(32).toString("hex")`.
   - `cli.ts` passes the bridge URL to PixelGUI via the `RAT_BRIDGE_URL` environment variable rather than process CLI arguments so the token is not exposed in `ps` listings to other local users.
   - All token comparisons use `timingSafeEqualStr()` (`crypto.timingSafeEqual` over UTF-8 buffers).

2. **`rat_panel` HttpOnly cookie bootstrap and URL stripping**
   - Initial WebView navigation hits `GET /?token=<token>`. `serveBridgeAsset()` verifies the token (query, `X-Rat-Token`, or existing `rat_panel` cookie) and responds with:
     ```http
     Set-Cookie: rat_panel=<token>; Path=/; HttpOnly; SameSite=Strict
     ```
   - On page load, `resolveAuthToken()` (`packages/rat-chat-web/src/api/client.ts`) extracts `?token=` (or fallback `<meta name="rat-token">`, `rat_token`/`rat-token` cookie, or `sessionStorage`), stores it in `sessionStorage` (`rat_panel_token`), and immediately removes it from the address bar and history via `window.history.replaceState(null, "", "/")`.

3. **`X-Rat-Token` and `X-Rat-Panel` authorization (`isBridgeApiAuthorized` in `http.ts`)**
   - **REST endpoints (`/api/state`, `/api/send`, `/api/permission`, `/api/stop`, `/api/focus`)** call `isBridgeApiAuthorized(req, url, token, /* allowQueryToken */ false)`:
     - Rejects query tokens.
     - Accepts the token from `X-Rat-Token` header or `rat_panel` cookie (`401` if missing/invalid).
     - Requires `X-Rat-Panel: 1` (`403` if absent). Because `X-Rat-Panel` is a non-safelisted custom header, cross-origin forms and simple CORS requests cannot attach it even if a browser sends `rat_panel`.
     - The frontend `fetch` wrapper additionally sets `credentials: "same-origin"` and `redirect: "error"`.
   - **SSE endpoint (`/api/events`)** calls `isBridgeApiAuthorized(req, url, token, /* allowQueryToken */ true)`:
     - Because the browser `EventSource` API cannot set custom headers, it authenticates either via `?token=<token>` or via the `rat_panel` `HttpOnly` cookie (`new EventSource(url, { withCredentials: true })`) / `X-Rat-Token`.

4. **Content Security Policy and HTTP Security Headers (`http.ts`)**
   Every bridge HTTP and SSE response carries `securityHeaders(..., BRIDGE_CSP_HEADER)`:
   ```http
   Content-Security-Policy: default-src 'self'; img-src 'self' data:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'
   Cache-Control: no-store
   Referrer-Policy: no-referrer
   X-Content-Type-Options: nosniff
   X-Frame-Options: DENY
   ```
   - `default-src 'self'` and `connect-src 'self'` prevent untrusted markdown/tool output from loading external scripts or exfiltrating session data over the network.
   - `img-src 'self' data:` allows inline base64 preview images without permitting remote image beacons.
   - `X-Frame-Options: DENY` prevents clickjacking; PixelGUI also sets `onOpenWindow="deny"`, and UI controls gate sensitive clicks on `isTrustedClick()` (`event.isTrusted === true`).

5. **Request & Path Hardening**
   - `parseRequestUrl()` catches malformed `Host` headers before auth and returns `400`.
   - `Bun.serve` sets `maxRequestBodySize` (`2 MiB` on ACP bridge & `rat-service`; `128 KiB` on mirror bridge) to bound chunked transfers without `Content-Length`, paired with `readJsonBody()` size and JSON-object validation.
   - `createAssetResolver()` rejects `..`, `\`, `\0`, and verifies `fs.realpathSync()` stays inside `distRoot`.

### 3.2 Multi-Session Host Service (`rat-service`)

- **Bearer Auth only**: All `/v1/*` routes require `Authorization: Bearer <token>` (`authorizeBearer`), verified in constant time. No cookies or query tokens are accepted.
- **Config file integrity**: `service.json` is stored with mode `0600` in a `0700` directory via temp-file + atomic `renameSync`. Damaged or non-config files throw rather than silently regenerating a new `host_id` (which would unpair clients). Overly permissive permissions (`mode & 0o077 !== 0`) are tightened back to `0600` on read.
- **Immediate token rotation**: `rat-service token --rotate` atomically rewrites `service.json`. `watchServiceToken()` detects the inode/mtime/size change in the running process; old tokens immediately get `401`, and open `/v1/events` and `/v1/sessions/:id/events` streams detect `currentToken() !== streamToken` and close.
- **Command injection prevention**: `POST /v1/sessions` rejects client-supplied `command` or `bin` fields (`400`); only server-configured `preset_id` values may spawn owners. `cwd` must be an absolute path to an existing directory without NUL bytes, and `:id` path parameters reject `.`, `..`, `/`, `\`, and `\0`.
- **Network boundary**: `rat-service` binds `127.0.0.1:7337` by default and relies on Tailscale Serve (`tailscale serve --bg http://127.0.0.1:7337`) for TLS termination and tailnet access control.

### 3.3 Owner & Local Filesystem Isolation (`rat-rex-owner`)

- `private_directory()` requires an absolute, non-symlink directory with strict `0700` permissions (`mode & 0o077 == 0`).
- Only absolute agent executable paths without NUL bytes are accepted by `create` / `attach`.
- Local Rex origin verification (`rex whoami --json` over `unix://`) ties each journal to its Rex host/session/block.

---

## 4. SSE Delta Streaming & Backpressure

### 4.1 Wakeup Loop and Adaptive Polling

Both the loopback bridge (`createBridgeSseResponse` in `http.ts`) and per-session service SSE (`serveSessionEvents` in `service-sse.ts`) combine **push wakeups** with **adaptive polling**:

```mermaid
sequenceDiagram
    participant Client as rat-chat-web (EventSource)
    participant SSE as createBridgeSseResponse (http.ts)
    participant Ctrl as OwnerSessionController
    participant Owner as rat-rex-owner (AF_UNIX)

    Client->>SSE: GET /api/events
    SSE->>Ctrl: subscribe(onNotify)
    loop While stream open
        SSE->>Ctrl: sync()
        Ctrl->>Owner: events(turn_id, cursor) and replay() when turn ends
        Owner-->>Ctrl: TurnSnapshot / ReplayResult
        SSE->>SSE: canPushSnapshot() and stateSignature() changed?
        SSE->>Client: data: ChatStateDeltaSnapshot (history_from, delta history, events or null)
        Note over SSE: Sleep activePollMs (75ms) or idlePollMs (500ms); woken early on POST /api/{send,permission,stop}
    end
    Note over SSE,Client: Every 15s: ": keepalive"
```

| Stream | Active Poll | Idle Poll | Keepalive | Delta Encoding |
| --- | --- | --- | --- | --- |
| ACP Bridge (`GET /api/events`) | `75 ms` (`turn?.active \|\| pending !== null`) | `500 ms` | `15,000 ms` | Yes (`createChatStateDeltaFormatter`) |
| Mirror Bridge (`GET /api/events`) | `350 ms` (`pending !== null`) | `900 ms` | `15,000 ms` | No (full `history` every changed frame) |
| Service Session (`GET /v1/sessions/:id/events`) | `75 ms` (`turn?.active \|\| pending !== null`) | `500 ms` | `15,000 ms` | No (full `ChatStateSnapshot` as `event: state`) |
| Service Host (`GET /v1/events`) | Event-driven + `1,000 ms` `hostPollTimer` | `1,000 ms` (while listeners > 0) | `15,000 ms` | Event-scoped (`session_created`, `session_updated`, `permission_requested`) |

`stateSignature(snap)` (`session-controller.ts`) hashes `revision`, `status`, `blocked`, `pending`, `pending_files`, `submission`, `history.length`, the active turn key (`id:active:stopping:cursor:stop_reason:error:events.length`), and offered permissions. Frames with an unchanged signature are not emitted.

### 4.2 Incremental Delta Framing (`createChatStateDeltaFormatter` & `mergeChatState`)

To avoid resending the entire conversation transcript on every streamed token or status change, the ACP bridge attaches a per-connection `createChatStateDeltaFormatter()` (`session-controller.ts`):

1. **Initial frame**: Sends `history_from: 0`, full `history`, and full `turn.events`. Records `sentHistoryLen` and `sentTurnKey = "${turn.id}:${turn.cursor}:${turn.events.length}"`.
2. **Subsequent frames**:
   - Sets `history_from = snap.history.length >= sentHistoryLen ? sentHistoryLen : 0` and sends only `snap.history.slice(historyFrom)` (`[]` when no new turns completed).
   - If `snap.turn` has the same `(id, cursor, events.length)` as `sentTurnKey`, elides `turn.events` by sending `events: null`.
3. **Client reconstruction (`mergeChatState` in `packages/rat-chat-web/src/components/chat-state.ts`)**:
   - Discards frames where `incoming.revision < current.revision`.
   - Applies `nextCompleted.splice(historyFrom, Infinity, ...incoming.history)` when `historyFrom <= nextCompleted.length` (this single rule handles both incremental ACP appends and full-replace mirror frames where `history_from` is omitted and defaults to `0`).
   - When `incoming.turn.events === null`, retains `current.turn.events` only if `turn.id` and `turn.cursor` match; otherwise rejects the frame to avoid rendering desynchronized state.

### 4.3 Stream Backpressure and Owner Event Compaction

Two layers prevent unbounded memory growth under slow clients or high-volume agent streams:

1. **HTTP SSE Backpressure (`canPushSnapshot` in `packages/rat-chat/src/http.ts`)**:
   - Before every `controller.enqueue(...)` of a snapshot (bridge SSE and session SSE), the server checks:
     ```ts
     controller.desiredSize === null || controller.desiredSize > 0
     ```
   - When a client stops draining its socket and the stream queue fills (`desiredSize <= 0`), the push is skipped rather than queueing snapshots in memory.
   - Because `lastSig` and the delta formatter's `sentHistoryLen` / `sentTurnKey` advance **only** when a frame is enqueued, skipping a frame never loses turns—the next poll after backpressure clears sends the full delta up to the latest snapshot.
   - Host events are not snapshots, so skipping one would lose it. A `/v1/events` stream with a full queue keeps its position in `HostEventLog` and sends everything after it once `pull` reports room.
   - Stream teardown (`req.signal` `"abort"` and `ReadableStream.cancel()`) clears poll/keepalive timers, unsubscribes controller listeners, and resolves any pending wakeup promise.

2. **Owner Live-Turn Ring Buffer (`rust/rat-core/src/wire/interaction.rs`)**:
   - Each active turn retains at most `MAX_EVENTS = 128` live events (`MAX_EVENT_BYTES = 64 KiB`, `MAX_RICH_EVENT = 2 MiB`, `MAX_RICH_TURN = 4 MiB`, `MAX_TEXT_TURN = 1 MiB`, `MAX_BLOCKS = 2048`).
   - When token-by-token events overflow the 128-entry `VecDeque`, `Evicted::add()` compacts evicted `assistant_text` chunks into one cumulative `assistant_text` event and folds evicted `tool_call` / `tool_call_update` entries into one latest-state `tool_call` per `tool_call_id` (bounded by `MAX_EVENT_BYTES`).
   - If non-compactable rich content or excess tool metadata is evicted, `dropped` is set to `true` in `TurnSnapshot` so clients can inform the user while keeping the complete reply text intact.

---

## 5. Rex Lua Plugin Architecture (`rex/rat_pane.lua`)

### 5.1 Module Entrypoints

The Lua plugin consists of `init.lua` and the core files under `rex/` (plus one standalone SwiftUI terminal-app adapter):

- **`init.lua`**: Dual entrypoint for Amber (`amber.setup`) and direct `dofile()`. Prepends `<repo>/rex/?.lua` and `<repo>/rex/?/init.lua` to `package.path`, loads `rat`, and calls `M.setup{}` automatically when executed with `rex.args ~= nil`.
- **`rex/rex-chat.lua`**: Amber entrypoint matching the repository name (`andrew-bierman/rex-chat`) so Amber does not require `main = "rat"`; delegates via `loadfile` to `rex/rat.lua`.
- **`rex/rat.lua`**: Exposes `M.setup(opts, _context)`, which loads and invokes the factory function in `rex/rat_pane.lua`.
- **`rex/rat_pane.lua`**: Core plugin implementation registering Rex actions and launch routing. It loads its submodules from `rex/rat_pane/`: `paths.lua` (binary and state directory resolution), `agents.lua` (agent registry), `discovery.lua` (process tree and cross-session discovery) and `placement.lua` (panel/split placement).
- **`rex/rat_terminal_app.lua`**: Optional separate adapter registering `rat_terminal_app_new` and `rat_terminal_app_reopen` for the native SwiftUI terminal-app presenter (`Rat terminal-app-launch`).

### 5.2 Internal Subsystems in `rex/rat_pane.lua` and `rex/rat_pane/`

```mermaid
flowchart TD
    Action["rex_chat(ctx, args)"] --> HasState{"args.state provided?"}
    HasState -- Yes --> StateExists{"sock or journal exists?"}
    StateExists -- Yes --> LaunchOpen["launch(..., 'open')"]
    StateExists -- No --> LaunchNew["launch(..., 'new')"]

    HasState -- No --> PickFlag{"args.pick == true?"}
    PickFlag -- No --> FocusedSock{"Focused block has sessions/block/sock?"}
    FocusedSock -- Yes --> LaunchOpen
    FocusedSock -- No --> FocusedAgent{"detect_pane_agent() recognized TUI agent?"}
    FocusedAgent -- Yes --> LaunchMirror["launch_mirror() -> rat-chat mirror"]
    FocusedAgent -- No --> Picker

    PickFlag -- Yes --> Picker["rex.ui.pick: saved sessions, cross-session agent panes, and + New presets"]
    Picker --> Dispatch{"Selected item"}
    Dispatch -- "mirror" --> LaunchMirror
    Dispatch -- "open / new" --> LaunchOpen
```

1. **Binary & State Directory Resolution**
   - `find_binary()` searches explicit/tilde paths, `PATH`, `AMBER_PREFIX/bin`, `$XDG_DATA_HOME/rex/plugins/.amber/bin`, `~/.local/share/rex/plugins/.amber/bin`, `~/.local/bin`, `~/.bun/bin`, `~/.opencode/bin`, `~/.local/share/mise/shims`, `/opt/homebrew/bin`, and `/usr/local/bin`. `file_exists()` explicitly treats Unix socket open errors (`socket` / `No such device or address`) as existing so `sock` checks work reliably in pure Lua.
   - `sessions_root_dir()` resolves `${XDG_DATA_HOME:-~/.local/share}/rat-chat/sessions`.
   - `fresh_state_dir(block_id)` allocates `<sessions_root>/<sanitized_block_id>`, appending `-<unix_timestamp>` (incrementing until free) whenever a `sock` or `journal` already exists so starting a `+ New` chat never silently resumes an old journal.
   - `origin_block_from_state_id(id)` extracts the canonical `block:<uuid>` using a strict `UUID_PATTERN` so `-<timestamp>` suffixes from `fresh_state_dir()` are never mistaken for part of the block UUID when reopening saved sessions.

2. **Agent Registry (`BUILTIN_AGENTS` + Custom `options.agents`)**
   - Ships 11 built-in definitions (`agy`, `claude` → `claude-agent-acp`, `codex` → `codex-acp`, `pi` → `pi-acp`, `opencode`, `copilot`, `kiro` → `kiro-cli`, `vibe` → `vibe-acp`, `cursor` → `cursor-agent`, `qwen`, and `gemini` with `show_in_new = false` for live-pane detection).
   - Builds `process_lookup` mapping process basenames to built-in or user-supplied `options.agents` entries (`key`, `name`/`title`, `command` or `bin`+`args`, `process`/`processes`).

3. **Process Tree & Cross-Session Discovery**
   - `snapshot_process_table()` runs `ps -eo pid=,ppid=,comm=` once per invocation via `rex.exec` (2s timeout) and indexes child PIDs by PPID.
   - `detect_pane_agent(session_id, block_id, proc_table)` queries `block.method` (`com.superlogical.terminal`, `process`), inspects `foreground`, `ancestors`, and `child` (`name`, `argv0`, `script`, `invoked_path`), and falls back to `find_descendant_agent()` (BFS up to depth 6 from `foreground.pid` / `child.pid`) to find agents wrapped in shells or `login`.
   - `discover_all_agent_panes()` calls `session.list`, scans the current session first followed by all other Rex sessions via `session.view` + recursive `collect_blocks()`, and returns every pane running a recognized agent.
   - `discover_sessions()` lists `sessions_root_dir()` via `rex.exec({"ls", "-1", root})`, classifying entries as `active` (`sock` present) or saved (`journal` present), sorted active-first.

4. **Placement & Responsive Viewport Bounds**
   - `resolve_placement()` maps `auto` and `panel` to floating layers (`session.new_layer`) and `split` to horizontal splits (`session.new_split` after `ctx.block_id`).
   - `is_compact_viewport()` queries terminal `size` (`columns < 85`) and `client.list` (`info.platform == "ios"`). When `options.panel_bounds` is not explicitly configured, compact viewports expand floating layers to `{ 0, 0, 1, 1 }` instead of the desktop default `{ 0.1, 0.06, 0.8, 0.88 }`.
   - `open_panel_or_split()` launches a `com.superlogical.terminal.shell` block with `shell = "none"`, `command = ...`, `exit = { on_completion = false }`, and the resolved `window_id`.
   - Remote panes (`ctx.server ~= nil`) are blocked by default unless `options.ssh = true`.

5. **Registered Actions**
   - `rex_chat` (*Chat: Open (Focused Pane or Pick)*): smart routing (`args.state` → focused live socket → focused live TUI mirror → `rex.ui.pick`).
   - `rex_chat_new` (*Chat: New ACP Pane*): launches `rat-chat new <state>` with explicit `--owner`, `--origin-block`, `--theme`, `--transparent`, `--session-id`, and `-- <agent...>`.
   - `rex_chat_open` (*Chat: Reopen ACP Pane*): launches `rat-chat open <state>`.

---

## 6. Source Map

| Area | Key Files |
| --- | --- |
| CLI & PixelGUI host | `packages/rat-chat/src/cli.ts`, `pixel-app.tsx`, `pixel-theme.ts`, `assets.ts`, `scripts/build.ts` |
| Owner IPC & session controller | `packages/rat-chat/src/owner.ts`, `session-controller.ts`, `attachments.ts` |
| Loopback HTTP/SSE bridge | `packages/rat-chat/src/server.ts`, `http.ts` |
| Live TUI mirror | `packages/rat-chat/src/tui-mirror.ts`, `mirror-transport.ts`, `mirror-parser.ts` |
| Multi-session `rat-service` | `packages/rat-chat/src/service-cli.ts`, `service.ts`, `service-auth.ts`, `service-presets.ts`, `service-scanner.ts`, `service-spawner.ts`, `service-sse.ts`, `host-event-log.ts`, `state-delta.ts`, `service-history.ts`, `history-search.ts`, `search-cli.ts`, `journal.ts`, `service-types.ts`, `demo-session.ts` |
| Web frontend & delta merge | `packages/rat-chat-web/src/api/client.ts`, `api/types.ts`, `api/attachments.ts`, `components/chat-state.ts`, `App.tsx` |
| Rust ACP owner | `rust/rat-core/src/bin/rat-rex-owner.rs`, `rust/rat-core/src/wire.rs`, `wire/interaction.rs`, `wire/content.rs`, `rust/rat-core/src/lib.rs` |
| Rex Lua plugin | `init.lua`, `rex/rat.lua`, `rex/rex-chat.lua`, `rex/rat_pane.lua`, `rex/rat_terminal_app.lua` |
