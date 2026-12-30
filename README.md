# rex-chat

Chat with your coding agent without giving up its terminal. `rex-chat` renders the conversation (streamed replies, tool approval cards, Stop, and Focus original terminal) while Rex owns the real terminal session — either over the [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) via `rat-rex-owner` or by mirroring a live TUI agent pane directly in Rex. Close the chat and the Rex session keeps running; reopen it to resume where you left off.

The macOS desktop bundle is named `Rat.app`, the standalone Rust ACP owner binary is `rat-rex-owner`, the PixelGUI CLI is `rat-chat` (symlinked as `rex-chat`), and the multi-session remote host service is `rat-service`.

![rex-chat on macOS: a streamed reply and a tool permission card](docs/screenshots/native-approval.png)

## Install Rex plugin & CLI (Linux & macOS)

Building from source requires [rustup](https://rustup.rs) (`rust-toolchain.toml` pins Rust 1.96.1, so no default toolchain is needed), Bun, Rex, and an ACP or TUI coding agent (`agy`, `claude`, `codex`, `opencode`, `pi`, `copilot`, etc.):

```sh
PREFIX="$HOME/.local/bin" ./scripts/install-local.sh
```

This builds `rat-rex-owner`, `rat-chat-web`, `rat-chat`, and `rat-service`, installs `rat-rex-owner`, `rat-chat`, `rex-chat` (symlink), and `pixel-app.cjs` into `~/.local/bin`, and bootstraps the PixelGUI runtime into `~/.local/share/rex-pixel`.

Load the plugin in `~/.config/rex/init.lua` (with [Amber](docs/PIXEL_CHAT.md#installing-with-amber) or `dofile("/path/to/rex-chat/init.lua").setup{}`):

```lua
amber.setup({
  plugins = {
    { "andrew-bierman/rex-chat", opts = { renderer = "auto", transparent = true } },
  },
})
```

Then reload Rex, install the plugin, and verify the config:

```sh
rex config reload
amber install andrew-bierman/rex-chat
rex config check
```

The plugin exposes three Rex actions:

- `rex_chat` (**Chat: Open (Focused Pane or Pick)**) — attaches to a live ACP socket for the focused pane, auto-mirrors a focused TUI agent pane (`rat-chat mirror`), or opens a cross-session picker for saved sessions, live agent panes across all Rex sessions, and new ACP chats.
- `rex_chat_new` (**Chat: New ACP Pane**) — opens a new ACP chat for an explicit state directory.
- `rex_chat_open` (**Chat: Reopen ACP Pane**) — reopens an existing ACP chat state directory.

On compact viewports (`< 85` columns) and iOS Rex clients, floating chat panels automatically expand to full-screen bounds. See [docs/PIXEL_CHAT.md](docs/PIXEL_CHAT.md) for Amber build commands, Live TUI Mirror usage, themes, and custom agent configuration.

## Install native macOS app (macOS 14+, Apple silicon)

GitHub Releases publish signed and notarized `Rat.zip` archives (plus `rat-rex-owner` tarballs for macOS arm64 and Linux x86_64). You need Rex and an ACP agent on `PATH`.

Install with Homebrew:

```sh
brew install --cask andrew-bierman/tap/rex-chat
```

Or install `v0.5.0` directly to `~/Applications/Rat.app`:

```sh
curl -fsSL https://raw.githubusercontent.com/andrew-bierman/rex-chat/main/scripts/install.sh | /bin/bash
```

This installs `~/Applications/Rat.app` after verifying its checksum, Developer ID signature, and notarization without `sudo`. Intel Macs aren't supported. Pass `-s -- upgrade`, `-s -- rollback`, or `-s -- uninstall` after `/bin/bash` to maintain or remove it.

## Build macOS app from source

```sh
./scripts/setup.sh --with-acp
./scripts/launch-acp.sh -- "$(command -v opencode)" acp
```

Click **New Conversation** or press `Cmd-N` to start a chat with the configured agent. See [docs/NATIVE-ACP.md](docs/NATIVE-ACP.md) for environment variables, setup checks, and troubleshooting.

## Multi-session remote service (`rat-service`)

For remote native clients (such as Canal AI on macOS, iOS, and iPadOS), `rat-service` exposes a Bearer-authenticated `/v1/*` HTTP+SSE API with `canal://connect` pairing over Tailscale Serve — no client-side `AF_UNIX` sockets or local binaries required. See [docs/HTTP-API.md](docs/HTTP-API.md).

## Documentation

| Guide | Purpose |
| --- | --- |
| [ROADMAP.md](ROADMAP.md) | Project-wide status (`v0.5.0`) and upcoming priorities |
| [docs/PIXEL_CHAT.md](docs/PIXEL_CHAT.md) | PixelGUI Rex plugin, Amber setup, Live TUI Mirror, CLI, and options |
| [docs/HTTP-API.md](docs/HTTP-API.md) | `rat-service` multi-session `/v1/*` HTTP+SSE API and Tailscale Serve setup |
| [docs/NATIVE-ACP.md](docs/NATIVE-ACP.md) | Native macOS `Rat.app` ACP configuration and disposable Rex tests |
| [docs/ACP-HARNESS-MATRIX.md](docs/ACP-HARNESS-MATRIX.md) | Supported ACP harnesses, qualification flows, and verification receipts |
| [docs/screenshots/README.md](docs/screenshots/README.md) | Screenshot walkthrough of streaming, approvals, Stop, and reattachment |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Standalone macOS `Rat.app` go-live queue and release-gate receipts |
| [docs/RELEASING.md](docs/RELEASING.md) | macOS signing, notarization, clean-Mac verification, and installer runbook |
| [docs/RELEASE-PREFLIGHT.md](docs/RELEASE-PREFLIGHT.md) | Local bundle inspection and preflight checks |
| [docs/THIRD-PARTY.md](docs/THIRD-PARTY.md) | Third-party dependency and license inventory |

## Experimental: Python terminal & KittyBrowser presenters

`rat-rex-owner` also works on Linux and macOS with the Python presenters in [experiments/kittybrowser/](experiments/kittybrowser/README.md) (HTML chat in KittyBrowser and a terminal UI) and the standalone `scripts/rat-pane` launcher documented in [docs/REX-PANES.md](docs/REX-PANES.md). Build `rat-rex-owner` from source with Cargo or download a release tarball.

## License

MIT
