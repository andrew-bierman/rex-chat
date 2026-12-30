# Architecture Guide

`rex-chat` separates **session ownership** from **UI presentation**: Rex owns the terminal and session lifetime, `rat-rex-owner` owns the coding-agent process and durable journal, and chat presenters (`rat-chat` PixelGUI WebView, native macOS `Rat.app`, or remote clients talking to `rat-service`) attach, stream, control, and detach without interrupting the underlying work.

This guide covers the end-to-end architecture across all five active layers:

1. **Rex Lua Plugin** (`init.lua`, `rex/rat.lua`, `rex/rat_pane.lua`, and `rex/rat_pane/*`)
2. **Rust ACP Owner** (`rust/rat-core`, `rat-rex-owner`)
3. **`rat-chat` CLI, Loopback Bridge & PixelGUI Host** (`packages/rat-chat`)
4. **Live TUI Mirror** (`packages/rat-chat/src/tui-mirror.ts`, `mirror-transport.ts`, `mirror-parser.ts`)
5. **Multi-Session Remote Service** (`rat-service`, `packages/rat-chat/src/service*.ts`)
6. **Web Frontend** (`packages/rat-chat-web`)

---

## System Overview

```text
                        ┌──────────────────────────────────────────────┐
                        │               Rex Terminal Host              │
                        │  init.lua -> rex/rat.lua -> rex/rat_pane.lua │
                        │    └─ rex/rat_pane/{paths,agents,            │
                        │                     discovery,placement}.lua │
                        └───────────────┬──────────────────┬───────────┘
                                        │                  │
                 ACP mode (panel/split) │                  │ Live TUI Mirror (local or -S host)
                                        ▼                  ▼
        ┌───────────────────────────────────┐    ┌────────────────────────────────────┐
        │ rat-chat (new/open/resume/serve)  │    │ rat-chat mirror [--server <host>]  │
        │  ├─ OwnerClient (AF_UNIX NDJSON)  │    │  ├─ RexTerminalMirrorTransport     │
        │  ├─ OwnerSessionController        │    │  │   (rex capture/send-key/api)    │
        │  ├─ Loopback HTTP/SSE Bridge      │    │  ├─ mirror-parser (multi-harness)  │
        │  └─ PixelGUI <WebView>            │    │  ├─ Loopback HTTP/SSE Bridge       │
        │      └─ rat-chat-web (React 19)   │    │  └─ PixelGUI <WebView>             │
        └─────────────────┬─────────────────┘    │      └─ rat-chat-web (React 19)    │
                          │                      └─────────────────┬──────────────────┘
                          │ <state-dir>/sock (0700 dir)            │ rex [-S <host>] CLI
                          ▼                                        ▼
        ┌───────────────────────────────────┐    ┌────────────────────────────────────┐
        │   rat-rex-owner (Rust, detached)  │    │  Live TUI Agent Pane in Rex        │
        │  ├─ Session<StdioAcp> + journal   │    │  (agy, claude, codex, opencode,    │
        │  ├─ Interaction (live turn/perms) │    │   pi, copilot, gemini, etc.)       │
        │  └─ ACP v1 JSON-RPC 2.0 stdio     │    └────────────────────────────────────┘
        └─────────────────▲─────────────────┘
                          │ <state-dir>/sock (discovered across sessions root)
                          │
        ┌─────────────────┴─────────────────┐
        │   rat-service (multi-session)     │
        │  ├─ service-auth (Bearer + watch) │
        │  ├─ service-scanner + spawner     │
        │  ├─ OwnerSessionController / Demo │
        │  └─ /v1/* REST + SSE (Tailscale)  │◄──── Remote clients (e.g. Canal AI)
        └───────────────────────────────────┘
```

### Design Invariants

- **Detached ownership:** Closing a PixelGUI panel, reloading the WebView, or disconnecting a remote client never terminates `rat-rex-owner` or the mirrored Rex terminal pane.
- **Single-origin loopback isolation:** `rat-chat` binds strictly to `127.0.0.1` with a per-run 256-bit token, `HttpOnly; SameSite=Strict` cookie (`rat_panel`), mandatory `X-Rat-Panel: 1` header on JSON endpoints, and strict Content Security Policy.
- **Shared session controller:** Both the single-session loopback bridge (`server.ts`) and the multi-session remote host (`service.ts`) drive `OwnerSessionController`, guaranteeing identical revision checks, permission offers, SSE delta framing, and failure classification.
- **Fail-closed uncertainty:** Any failure before a prompt is journaled or dispatched keeps the composer usable (`rejected`); ambiguous post-dispatch or transport failures freeze further mutations (`blocked` / `uncertain`) until replay settles state.

---

## 1. Rex Lua Plugin (`rex/rat_pane.lua` & `rex/rat_pane/*`)

### Entrypoints

- [`init.lua`](../init.lua) supports both [Amber](PIXEL_CHAT.md#installing-with-amber) plugin installation and direct `dofile()` loading. It prepends `<repo>/rex/?.lua` and `<repo>/rex/?/init.lua` to `package.path` and delegates to [`rex/rat.lua`](../rex/rat.lua).
- [`rex/rat.lua`](../rex/rat.lua) exposes `M.setup(opts)` and loads [`rex/rat_pane.lua`](../rex/rat_pane.lua) via `loadfile` relative to its own directory (falling back to `require("rat_pane")`).
- [`rex/rex-chat.lua`](../rex/rex-chat.lua) aliases `rex/rat.lua` so `require("rex-chat")` works cleanly under Amber.

### Submodule Decomposition

[`rex/rat_pane.lua`](../rex/rat_pane.lua) loads four single-responsibility modules under `rex/rat_pane/` relative to its script path (`load_submodule`):

| Module | Responsibility |
| --- | --- |
| [`rex/rat_pane/paths.lua`](../rex/rat_pane/paths.lua) | Home expansion, `file_exists` (detects regular files and Unix sockets while rejecting directories), deduplicated search directories (`PATH`, `$AMBER_PREFIX/bin`, `$XDG_DATA_HOME/rex/plugins/.amber/bin`, `~/.local/bin`, `~/.bun/bin`, `~/.opencode/bin`, `~/.local/share/mise/shims`, Homebrew), per-invocation memoized `new_binary_finder()`, session root `${XDG_DATA_HOME:-~/.local/share}/rat-chat/sessions`, collision-avoiding `fresh_state_dir()`, and `origin_block_from_state_id()` (extracts `block:<uuid>` without folding timestamp suffixes). |
| [`rex/rat_pane/agents.lua`](../rex/rat_pane/agents.lua) | `BUILTIN_AGENTS` registry (`agy`, `claude`, `codex`, `pi`, `opencode`, `copilot`, `kiro`, `vibe`, `cursor`, `qwen`, plus `gemini` with `show_in_new = false`), `compile_registry()` merging user `opts.agents`, and `resolve_agent_command()`. |
| [`rex/rat_pane/discovery.lua`](../rex/rat_pane/discovery.lua) | Lazy process-tree inspection (`new_lazy_proc_table()` defers `ps -eo pid=,ppid=,comm=` until a pane has a numeric PID whose `foreground`/`ancestors`/`child` names did not directly match a registered agent, running at most once per action), BFS descendant search (depth <= 6), `detect_pane_agent()` via `block.method` (`process`), `discover_sessions()`, `collect_blocks()`, per-invocation cached `get_session_view()`, and cross-session `discover_all_agent_panes()` (`session.list` + `session.view`). |
| [`rex/rat_pane/placement.lua`](../rex/rat_pane/placement.lua) | Placement resolution (`auto`/`panel`/`split`), `resolve_window_id()` reusing `view_cache`, compact viewport detection (`is_compact_viewport()` checks `block.method` `size` `< 85` columns or `client.list` `platform == "ios"` and defaults to full-screen `{0, 0, 1, 1}` bounds), and `open_panel_or_split()` invoking `session.new_layer` or `session.new_split` with `flavor = "com.superlogical.terminal.shell"` and `shell = "none"`. |

### Actions & Dispatch Flow

Loading the plugin registers three Rex actions:

- **`rex_chat`** (`args = { state?, placement?, pick?, theme? }`):
  1. **Explicit `args.state`**: opens an existing `sock` or `journal` with `rat-chat open`, or starts a new session with `rat-chat new`.
  2. **Live socket fast path** (when `args.pick ~= true`): if `<sessions_root>/<sanitized_block_id>/sock` exists, runs `rat-chat open` without spawning `ps`.
  3. **Focused TUI agent auto-mirror** (when `args.pick ~= true`): calls `detect_pane_agent()`; if a recognized TUI agent is running in the focused pane, launches `rat-chat mirror` targeting that block (and forwarding `--server <ctx.server>` when `opts.ssh = true`).
  4. **Cross-session picker (`rex.ui.pick`)**: combines saved/live sessions (`Attach:` / `Reopen:`), live agent panes across all Rex sessions (`Pane:`), and `+ New <Agent> ACP Chat` entries using a single cached `fresh_state_dir(ctx.block_id)` probe per invocation.
- **`rex_chat_new`** (`args = { state, theme? }`): directly launches `rat-chat new <state>`.
- **`rex_chat_open`** (`args = { state, theme? }`): directly launches `rat-chat open <state>`.

---

## 2. Rust ACP Owner (`rust/rat-core`, `rat-rex-owner`)

[`rust/rat-core`](../rust/rat-core/README.md) implements the durable ACP session engine (`rat-core`) and standalone detached daemon binary ([`rat-rex-owner.rs`](../rust/rat-core/src/bin/rat-rex-owner.rs)).

### Module Breakdown

- [`rust/rat-core/src/lib.rs`](../rust/rat-core/src/lib.rs): `Session<A>`, `RexOrigin`, `Turn`, `PromptReply`, `Failure`, and the append-only journal codec.
- [`rust/rat-core/src/wire.rs`](../rust/rat-core/src/wire.rs): `StdioAcp` — spawns the ACP v1 agent over stdio JSON-RPC 2.0, handles `initialize`, `session/new`, `session/resume`/`session/load`, `session/prompt`, and `session/cancel`. Enforces `REQUEST_TIMEOUT = 25s` for handshake calls, `TURN_IDLE_TIMEOUT = 30 min` (overridable via `RAT_TURN_IDLE_SECS`, paused while waiting on a permission decision), and `STOP_IDLE_TIMEOUT = 120s`.
- [`rust/rat-core/src/wire/content.rs`](../rust/rat-core/src/wire/content.rs): Validates and converts prompt attachments (`resource_link`, embedded `resource`, base64 PNG/JPEG `image`) and enforces attachment/size caps.
- [`rust/rat-core/src/wire/interaction.rs`](../rust/rat-core/src/wire/interaction.rs): `Interaction` live-turn state machine holding the active turn ID, streaming event ring (`MAX_EVENTS = 128`, coalescing older assistant text and tool calls while setting `dropped = true` if older thoughts/rich blocks were evicted; `MAX_EVENT_BYTES = 64 KiB`, `MAX_RICH_EVENT = 2 MiB`, `MAX_RICH_TURN = 4 MiB`, `MAX_TEXT_TURN = 1 MiB`, `MAX_BLOCKS = 2048`), pending `session/request_permission` responders, and cancellation triggers.

### State Directory Layout (`0700`)

Each ACP session lives in a private (`0700`) state directory under `${XDG_DATA_HOME:-~/.local/share}/rat-chat/sessions/<id>`:

| File | Owner | Purpose |
| --- | --- | --- |
| `sock` | `rat-rex-owner` | Private `AF_UNIX` stream socket; removed automatically by the RAII `Socket` guard on clean exit. |
| `journal` | `rat-rex-owner` | Durable append-only transcript, Rex origin binding (`RexOrigin`), and ACP session ID. |
| `launch.json` | `rat-rex-owner` | Persisted `{ cwd, agent, args }` so `rat-rex-owner <dir> resume` can restart the agent and reopen the journal. |
| `meta.json` | `rat-service` | Optional `0600` metadata (`name`, `cwd`) for multi-session display. |
| `owner.stderr.log` | `rat-service` | Captured stderr output from spawned owners for fast startup diagnostics. |

### CLI & Unix Socket Protocol

CLI entrypoints in [`rat-rex-owner.rs`](../rust/rat-core/src/bin/rat-rex-owner.rs):

- `rat-rex-owner <dir> create <abs-agent> [args...]` — binds `sock`, writes `launch.json`, runs `Session::create`, and serves requests.
- `rat-rex-owner <dir> attach <acp-session-id> <abs-agent> [args...]` — attaches to an existing ACP session (`Session::attach`).
- `rat-rex-owner <dir> resume` — reads `launch.json` and calls `Session::reopen`.
- `rat-rex-owner <dir> discover` / `focus` — one-shot client commands that query `sock` and optionally run `rex focus -s <session_id> <block_id>`.

Clients connect over `sock` and send one JSON object per connection (`#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]`):

| `op` | Payload | Response / Behavior |
| --- | --- | --- |
| `discover` | `{ "op": "discover" }` | `{ version: 1, rex, acp_session_id, prompt_capabilities }`. |
| `replay` | `{ "op": "replay", "cursor": 0, "rich": true, "limit"?: n }` | Single-pass buffered JSON page (`REPLAY_PAGE_BYTES = 12 MiB` rich / `4 MiB` plain) read from `Owner.history` without waiting for an active turn on `Owner.session`. |
| `events` | `{ "op": "events", "turn_id"?: "...", "cursor": 0 }` | `{ turn: TurnSnapshot \| null }` from `Interaction`. |
| `submit` | `{ "op": "submit", "text": "...", "attachments": [...] }` | Serialized via `Owner.submission` + `Owner.session`; runs ACP `session/prompt`, appends to `journal` + `history`, returns `{ cursor }`. |
| `select_permission` | `{ "op": "select_permission", "turn_id": "...", "permission_id": n, "option_id": "..." }` | Resolves an open permission responder in `Interaction`; returns `{ queued: true }`. |
| `stop` | `{ "op": "stop", "turn_id": "..." }` | Marks turn `stopping` and emits ACP `session/cancel`; returns `{ queued: true }`. |

Concurrency safeguards: up to **16 concurrent client threads** (`ClientPermit`), `REQUEST_DEADLINE = 10s` per socket read, `2s` write timeout with a 64 KiB `BufWriter`, `SETTLE_LIMIT = 2s` for post-turn journal settlement, and `linger()` (`100ms`) drain on refusal so clients receive JSON error envelopes instead of `ECONNRESET`.

---

## 3. `rat-chat` CLI, Loopback Bridge & PixelGUI Host (`packages/rat-chat`)

### Build & Packaging Pipeline

1. [`packages/rat-chat-web/scripts/build.ts`](../packages/rat-chat-web/scripts/build.ts) runs `Bun.build` with `bun-plugin-tailwind` to bundle `index.html` into minified browser assets in `packages/rat-chat-web/dist`.
2. [`packages/rat-chat/scripts/build.ts`](../packages/rat-chat/scripts/build.ts) compiles [`src/pixel-app.tsx`](../packages/rat-chat/src/pixel-app.tsx) to `dist/pixel-app.cjs` (externalizing `electron`, `@zenbu-labs/pixel`, `react`, `react-dom`), embeds `rat-chat-web/dist` and `dist/pixel-app.cjs` into a temporary `src/assets.generated.ts`, builds standalone single-file binaries (`dist/rat-chat` and `dist/rat-service`) via `bun build --compile`, and restores `src/assets.generated.ts` to an empty stub.

### CLI Modes ([`src/cli.ts`](../packages/rat-chat/src/cli.ts))

- `new <state-dir>` / `open <state-dir>` / `resume <state-dir>`: ensures `rat-rex-owner` is running (spawning detached if needed, honoring `--owner`, `--session-id`, `--origin-block` / `RAT_ORIGIN_BLOCK`, and augmenting minimal launchd/systemd `PATH` via `buildAugmentedPath`), starts the loopback bridge (`startBridgeServer`), materializes embedded `pixel-app.cjs` if running standalone, and spawns the PixelGUI Electron host (`@zenbu-labs/pixel`).
- `serve <state-dir>`: starts only the loopback HTTP/SSE bridge and prints `{ url, token, port }` JSON on stdout.
- `mirror --session <id> --block <id> [--server <host>] [--serve-only]`: runs `startMirrorBridgeServer` (and PixelGUI unless `--serve-only`).
- `setup`: installs `@zenbu-labs/pixel` into `${XDG_DATA_HOME:-~/.local/share}/rex-pixel` (also discovered from legacy `~/.local/share/rat-chat/pixel`, `PIXEL_ELECTRON_APP`, or `PIXEL_PACKAGE_DIR`).

### Owner Client & Shared Session Controller

- [`src/owner.ts`](../packages/rat-chat/src/owner.ts): `OwnerClient` speaks NDJSON over `<state-dir>/sock` with strict byte caps (`STANDARD_REQUEST_LIMIT = 64 KiB`, `RICH_REQUEST_LIMIT = 2 MiB`, `RESPONSE_LIMIT = 8 MiB`), `DEFAULT_TIMEOUT_MS = 5s`, and `SUBMIT_TIMEOUT_MS = 0` (turns never time out on the client side). Classifies failures into `OwnerError.code` (`timeout`, `transport`, `limit`, `protocol`, `owner`) and `gone` (no listener on socket).
- [`src/session-controller.ts`](../packages/rat-chat/src/session-controller.ts): `OwnerSessionController` implements `SessionController`:
  - Maintains `discovery`, `history`, `turn`, `status`, `blocked`, `pending`, `submission`, and monotonic `revision`.
  - Enforces optimistic revision matching (`409 Conflict` on stale revisions, expired turns, invalid offers, or duplicate control attempts tracked in `controlsSent`).
  - Validates UTF-8 well-formedness, NUL bytes, `MAX_PROMPT_BYTES = 64 KiB`, and up to 8 attachments via [`src/attachments.ts`](../packages/rat-chat/src/attachments.ts) before touching the owner.
  - Loads prior history even mid-turn using a one-shot `EARLY_HISTORY_TIMEOUT_MS = 1000ms` guard.
  - Emits incremental SSE updates via `createChatStateDeltaFormatter()`: initial frame carries `history_from: 0` and full `turn.events`; subsequent frames carry only newly appended history (`history_from: prevLen`) and set `turn.events: null` whenever `(turn.id, turn.cursor, turn.events.length)` is unchanged.

### Loopback HTTP/SSE Bridge ([`src/server.ts`](../packages/rat-chat/src/server.ts) & [`src/http.ts`](../packages/rat-chat/src/http.ts))

Routes served on `127.0.0.1:<ephemeral-port>`:

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /?token=<t>` | Query token, `X-Rat-Token`, or `rat_panel` cookie | Serves `index.html` and sets `Set-Cookie: rat_panel=<t>; Path=/; HttpOnly; SameSite=Strict` so WebView reloads stay authenticated. |
| `GET /<asset>` | Static asset | Served via [`src/assets.ts`](../packages/rat-chat/src/assets.ts) (disk `webDistDir` or embedded `GENERATED_ASSETS`), blocking `..`, `\`, NUL bytes, directories, and symlink escapes. |
| `GET /api/state` | Token + `X-Rat-Panel: 1` | Syncs from owner and returns `ChatStateSnapshot`. |
| `GET /api/events` | Query token or `rat_panel` cookie | Adaptive SSE stream (`activePollMs = 75ms`, `idlePollMs = 500ms`, `: keepalive` every `15s`), delta-formatted and backpressure-guarded (`canPushSnapshot` skips pushes when `desiredSize <= 0`). |
| `POST /api/send` | Token + `X-Rat-Panel: 1` | Submits prompt + attachments (`2 MiB` body cap, mandatory `revision`), returns `202`. |
| `POST /api/permission` | Token + `X-Rat-Panel: 1` | Resolves a pending tool permission (`64 KiB` body cap, mandatory `revision`), returns `202`. |
| `POST /api/stop` | Token + `X-Rat-Panel: 1` | Requests turn cancellation (`64 KiB` body cap, mandatory `revision`), returns `202`. |
| `POST /api/focus` | Token + `X-Rat-Panel: 1` | Invokes `focusTerminal()` for the discovered Rex session/block. |

### PixelGUI WebView Host ([`src/pixel-app.tsx`](../packages/rat-chat/src/pixel-app.tsx) & [`src/pixel-theme.ts`](../packages/rat-chat/src/pixel-theme.ts))

`startPixelApp()` mounts a full-pane `@zenbu-labs/pixel` `<WebView>` pointing at the loopback bridge URL, augmented with Rex terminal ANSI colors (`terminalTheme`) and optional `--theme` preset. It sets `onOpenWindow="deny"`, enables `clipboardRead` and `autoFocus`, forwards `{ transparent: true }` for macOS Liquid Glass transparency, and binds `Ctrl-Q` to quit the panel cleanly.

---

## 4. Live TUI Mirror (`tui-mirror.ts`, `mirror-transport.ts`, `mirror-parser.ts`)

Live TUI Mirror lets `rat-chat-web` render and drive any TUI coding agent already running in a Rex pane—locally or on a remote host—using the exact same `BridgeServer` HTTP/SSE contract as ACP mode.

### Transport Layer ([`src/mirror-transport.ts`](../packages/rat-chat/src/mirror-transport.ts))

`RexTerminalMirrorTransport` implements `MirrorTransport` by invoking `rex` (with `-S <host>` prepended to every call when `--server` / `-S` is set):

- **`readTranscript()`**: Runs `rex capture -s <session> -b <block> --trim --unwrap` and `block.method` `program_status` (matching `working|running|busy|thinking|streaming|generating` for `busy`), plus `block.method` `title` cached with a **5-second TTL** (`titleTtlMs = 5_000`), reducing active-streaming subprocess spawns by 33% (2 spawns per poll instead of 3).
- **`paste(text)`**: Sanitizes text (`sanitizeMirrorText` strips control characters and collapses newlines) and sends `{ type: "paste", payload: { text } }` via `rex api call --session <session> block.event -`.
- **`pressEnter()` / `sendInterrupt()`**: Sends `enter` or `ctrl+c` via `rex send-key -s <session> -b <block>`.
- **`focusTarget()`**: Calls `session.focus_block` via `rex api call`.

### Multi-Harness Transcript Parser ([`src/mirror-parser.ts`](../packages/rat-chat/src/mirror-parser.ts))

`parseTerminalCaptureToHistory(rawText)` turns raw terminal scrollback into `{ history, trailingUserPrompt }`:

1. **`stripAnsi()`**: Removes OSC, DCS/APC/PM/SOS, CSI, and 2-byte/charset escape sequences and normalizes line endings.
2. **Pass 1 (convention detection)**: Scans outside Markdown fenced code blocks (` ``` ` / `~~~`, honoring CommonMark §4.5 so single-line ```` ```inline``` ```` spans do not open a fence) to determine whether the transcript uses strong/boxed prompt markers (`❯`, `›`, `You:`, `User:`, `Human:`, or boxed `│ > ... │`) or bare ASCII `> `.
3. **Pass 2 (turn extraction)**:
   - When strong or boxed markers are present, bare `> ...` lines inside replies stay intact as Markdown blockquotes; otherwise bare `> ` splits turns.
   - Multi-line boxed prompts (`│   wrapped text │`) append cleanly to the current prompt, while empty boxed composers (`│ > │`) are ignored.
   - Trailing TUI chrome (box borders, horizontal rules, empty prompt cursors, shortcut footers like `? for shortcuts` / `shift+tab to ...`, and live spinner lines) is stripped so active turns expose a clean `trailingUserPrompt`.
   - Captures without any prompt markers degrade gracefully to a single `{ prompt: "(terminal)", reply }` entry.

### Bridge Reconciliation ([`src/tui-mirror.ts`](../packages/rat-chat/src/tui-mirror.ts))

`startMirrorBridgeServer()` polls the transport (`activePollMs = 350ms`, `idlePollMs = 900ms`, `keepaliveMs = 15s`, `enterDelayMs = 60ms`), serializes `paste` + `enter` + `ctrl+c` operations on a single `typing` promise chain, and uses monotonic `inputs` and `stops` counters so a capture started before a send or stop is never misclassified as that actions result. Because mirrored terminal replies grow in place and old scrollback can roll off, SSE sends full authoritative frames that splices cleanly.
