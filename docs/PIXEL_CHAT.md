# PixelGUI Chat in Rex

`rat-chat` (symlinked as `rex-chat`) renders coding-agent conversations in a WebView panel or split inside Rex using PixelGUI (`@zenbu-labs/pixel`), React 19, Vercel AI Elements, and Apple Liquid Glass styling on macOS.

It supports two transports:

1. **ACP mode (`new`, `open`, `resume`, `serve`)** — connects to `rat-rex-owner` over a private Unix socket (`<state-dir>/sock`) for structured ACP v1 streaming, tool permission cards, cancellation, and durable session replay.
2. **Live TUI Mirror mode (`mirror`)** — attaches directly to an already-running TUI agent pane in Rex (reading via `rex capture` and sending input through Rex) with no ACP adapter required.

## Architecture

```
ACP mode:
  rat-rex-owner (Rust ACP owner + Unix socket)
    └── rat-chat (Bun binary: CLI, OwnerClient, loopback HTTP/SSE bridge)
          └── PixelGUI <WebView>
                └── React + Vercel AI Elements + Apple Liquid Glass UI

Live TUI Mirror mode:
  Live Rex TUI pane (claude, codex, opencode, agy, gemini, etc.)
    └── rat-chat mirror (rex capture polling + Rex input transport + loopback HTTP/SSE bridge)
          └── PixelGUI <WebView>
                └── React + Vercel AI Elements + Apple Liquid Glass UI
```

1. **`rat-rex-owner`** owns the ACP agent process and exposes a private Unix socket (`<state-dir>/sock`) for `discover`, `focus`, `resume`, `attach`, and `request`.
2. **`rat-chat`** (`packages/rat-chat`) connects to `rat-rex-owner` (or mirrors a live Rex terminal block), starts a loopback HTTP/SSE bridge (`127.0.0.1` with a per-run Bearer token), and opens a PixelGUI `<WebView>` pointing at the bundled `rat-chat-web` frontend.
3. **Frontend** (`packages/rat-chat-web`) renders streaming turns, tool calls, reasoning, approval cards, and prompt input using React, Vercel AI Elements, and Apple Liquid Glass surfaces.

## Building `rat-chat` & `rat-service`

Both the frontend (`packages/rat-chat-web`, using Bun's native bundler + `bun-plugin-tailwind`) and the host/bridge binaries (`packages/rat-chat`, using `Bun.serve` + `bun build --compile`) are pure Bun:

```sh
# 1. Build the frontend assets with Bun + Tailwind v4
bun install --cwd packages/rat-chat-web
bun run --cwd packages/rat-chat-web build

# 2. Build/compile the standalone rat-chat and rat-service binaries
#    (embeds web assets and pixel-app.cjs into dist/rat-chat)
bun install --cwd packages/rat-chat
bun run --cwd packages/rat-chat build

# 3. Bootstrap the PixelGUI Electron runtime (if using the prebuilt binary standalone)
./packages/rat-chat/dist/rat-chat setup
```

Or run `PREFIX="$HOME/.local/bin" ./scripts/install-local.sh` to build `rat-rex-owner`, `rat-chat-web`, and `rat-chat`, install `rat-rex-owner`, `rat-chat`, `rex-chat` (symlink), and `pixel-app.cjs` into `~/.local/bin`, and run `rat-chat setup`.

`rat-chat setup` installs `@zenbu-labs/pixel` into `~/.local/share/rex-pixel` (respecting `XDG_DATA_HOME`). `rat-chat` also auto-discovers `~/.local/share/rat-chat/pixel` (legacy fallback), `PIXEL_ELECTRON_APP`, `PIXEL_PACKAGE_DIR`, local `node_modules`, and global Bun/Homebrew installs.

Ensure `rat-rex-owner` is available on `PATH` (or pass `--owner /path/to/rat-rex-owner` / `RAT_REX_OWNER`):

```sh
cargo build --manifest-path rust/rat-core/Cargo.toml --locked --release --features acp-wire --bin rat-rex-owner
```

## CLI Usage

```sh
rat-chat new <state-dir> [--owner <bin>] [--session-id <id>] [--origin-block <id>] [--transparent] [--theme <name>] [-- <agent> ...]
rat-chat open <state-dir> [--owner <bin>] [--origin-block <id>] [--transparent] [--theme <name>]
rat-chat resume <state-dir> [--owner <bin>] [--origin-block <id>] [--transparent] [--theme <name>]
rat-chat serve <state-dir> [--owner <bin>] [--port <n>] [--theme <name>]
rat-chat mirror --session <rex-session> --block <rex-block> [--agent <name>] [--cwd <dir>] [--transparent] [--theme <name>] [--port <n>] [--serve-only]
rat-chat setup
```

- `new`: Start or connect to `rat-rex-owner` for `<state-dir>` (optionally attaching to an existing ACP session with `--session-id`) and open PixelGUI.
- `open`: Connect to a live `rat-rex-owner` socket at `<state-dir>`, or resume it if `launch.json` exists, and open PixelGUI.
- `resume`: Explicitly resume a saved `rat-rex-owner` session from `launch.json` at `<state-dir>`.
- `serve`: Start only the loopback HTTP/SSE bridge and print `{ url, token, port }` as JSON.
- `mirror`: Mirror a live Rex TUI pane bidirectionally via `rex capture` + Rex input (add `--serve-only` to run only the bridge and print `{ url, token, port }`).
- `setup`: Install the `@zenbu-labs/pixel` Electron runtime into `~/.local/share/rex-pixel`.

## Installing with Amber

Add `andrew-bierman/rex-chat` to your `~/.config/rex/init.lua`:

```lua
local amber = dofile(os.getenv("HOME") .. "/.local/share/rex/amber/amber.lua")

amber.setup({
  plugins = {
    {
      "andrew-bierman/rex-chat",
      build = 'cargo build --manifest-path rust/rat-core/Cargo.toml --locked --release --features acp-wire --bin rat-rex-owner && mkdir -p "$AMBER_PREFIX/bin" && cp "${CARGO_TARGET_DIR:-rust/rat-core/target}/release/rat-rex-owner" "$AMBER_PREFIX/bin/rat-rex-owner" && bun install --cwd packages/rat-chat-web && bun run --cwd packages/rat-chat-web build && bun install --cwd packages/rat-chat && bun run --cwd packages/rat-chat build && cp packages/rat-chat/dist/rat-chat "$AMBER_PREFIX/bin/rat-chat" && cp packages/rat-chat/dist/pixel-app.cjs "$AMBER_PREFIX/bin/pixel-app.cjs" && ln -sf rat-chat "$AMBER_PREFIX/bin/rex-chat" && "$AMBER_PREFIX/bin/rat-chat" setup',
      opts = {
        renderer = "auto",
        placement = "auto", -- "auto" | "panel" | "split"
        transparent = true,
        -- theme = "tokyo-night",
        -- ssh = true, -- allow launching from remote Rex panes (ctx.server)
      },
    },
  },
})
```

Then reload Rex so it loads the plugin spec, install `rex-chat`, and verify your config:

```sh
rex config reload
amber install andrew-bierman/rex-chat
rex config check
```

### Rex Actions

Loading the plugin exposes three 100% Rex-native actions:

- `rex_chat` (**Chat: Open (Focused Pane or Pick)**, `args = { state = "string?", placement = "string?", pick = "boolean?", theme = "string?" }`)
  - If `state` is given, opens or creates an ACP session at that path.
  - Otherwise, unless `pick = true`:
    1. If a live ACP socket already exists for the focused block (`~/.local/share/rat-chat/sessions/<block>/sock`), attaches to it.
    2. If a recognized TUI coding agent is running in the focused pane (including descendants of `login`/shells), opens Live TUI Mirror (`rat-chat mirror`) for that pane.
    3. Otherwise opens `rex.ui.pick` listing saved/live ACP sessions, live TUI agent panes discovered across **all** Rex sessions, and `+ New <Agent> ACP Chat` entries for every installed preset.
- `rex_chat_new` (**Chat: New ACP Pane**, `args = { state = "string", theme = "string?" }`)
- `rex_chat_open` (**Chat: Reopen ACP Pane**, `args = { state = "string", theme = "string?" }`)

Built-in agent presets auto-discovered from `PATH`, Amber `.amber/bin`, `~/.local/bin`, `~/.bun/bin`, `~/.opencode/bin`, `~/.local/share/mise/shims`, and Homebrew: `agy`, `claude` (`claude-agent-acp`), `codex` (`codex-acp`), `pi` (`pi-acp`), `opencode`, `copilot`, `kiro` (`kiro-cli`), `vibe` (`vibe-acp`), `cursor` (`cursor-agent`), and `qwen` (plus `gemini` live-pane detection).

## Configuring `rex/rat_pane.lua` Directly

You can also load `init.lua` or `rex/rat_pane.lua` directly without Amber:

```lua
require("rat_pane") {
  renderer = "pixel", -- "pixel" | "auto" (default: "auto")
  placement = "auto", -- "auto" | "panel" | "split" (default: "auto" -> floating panel)
  panel_bounds = { 0.1, 0.06, 0.8, 0.88 }, -- omitted -> auto { 0, 0, 1, 1 } on iOS or < 85 cols
  bin = "/absolute/path/to/rex-chat", -- optional; searches PATH, .amber/bin, and common shims
  transparent = true, -- optional; passes --transparent to rat-chat
  theme = "tokyo-night", -- optional; passes --theme (overridable per invocation via args.theme)
  ssh = false, -- optional; when true, allows launching from remote ctx.server panes
  owner = "/absolute/path/to/rat-rex-owner", -- optional; passes --owner on "new"/"open"
  agent = { "/absolute/path/to/opencode", "acp" }, -- optional default ACP agent command
  agents = { -- optional custom agent presets for picker & live-pane detection
    { key = "myagent", name = "MyAgent", command = { "my-acp-bin", "--serve" }, process = "my-tui" },
  },
}
```

For the legacy/experimental KittyBrowser HTML presenter, use the standalone `scripts/rat-pane` CLI launcher documented in [docs/REX-PANES.md](REX-PANES.md).
