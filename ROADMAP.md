# rex-chat Roadmap

This roadmap tracks the active milestones for **rex-chat** across the PixelGUI Rex plugin & CLI (`rat-chat` / `rex-chat`), the Rust ACP session owner (`rat-rex-owner`), the multi-session remote host service (`rat-service`), and the standalone macOS desktop app (`Rat.app`).

For the standalone macOS `v0.1.0` go-live verification receipts and launch-gate bead history, see [docs/ROADMAP.md](docs/ROADMAP.md).

## Current baseline (`v0.5.0`)

Shipped and covered by automated CI across Linux and macOS:

- **Rust ACP owner (`rat-rex-owner`)**: Exclusive Unix-socket owner over ACP v1 with streaming turns, explicit tool permission approve/reject, `session/cancel`, durable replay, `session/resume` / `session/load` attach (`--session-id`), typed attachments (image, embedded context, resource links), and release tarballs for `darwin-arm64` and `linux-x86_64`.
- **PixelGUI Rex plugin & CLI (`rex-chat` / `rat-chat`)**: Pure-Bun compiled CLI + React 19 / Vercel AI Elements WebView UI with Apple Liquid Glass styling, 100% Rex-only Lua plugin (`rex_chat`, `rex_chat_new`, `rex_chat_open`), floating panel or split placement, automatic full-screen bounds and compact/iOS mobile layout, theme presets, and 10+ built-in agent presets plus custom `opts.agents`.
- **Live TUI Mirror (`rat-chat mirror`)**: Bidirectional chat over already-running TUI agent panes via `rex capture` + Rex input, with focus-aware auto-mirroring and cross-session live agent pane discovery in the `rex_chat` picker.
- **Multi-session host service (`rat-service`)**: Bearer-authenticated `/v1/*` HTTP+SSE API with `canal://connect` pairing URIs, server-configured agent presets, Tailscale Serve compatibility, and `--demo` mode for remote native clients (e.g. Canal AI).
- **Standalone macOS app (`Rat.app`)**: SwiftUI desktop client (macOS 14+, Apple silicon) with signed, notarized, and stapled `Rat.zip` artifacts published on every `v*` tag through `v0.5.0`.

## Near-term priorities

### 1. Distribution & installer parity

- ✅ **macOS installer pin** (done in [#89](https://github.com/andrew-bierman/rex-chat/pull/89)): `scripts/install.sh` and `scripts/test-install.sh` install `v0.5.0` (`Rat.zip` SHA-256 `480b5810237cca1a76db53e0afca6b0a4c2c26baab14b910748d89f3530e6241`). Follow-up: automate pin promotion during tagged releases.
- ✅ **Homebrew cask** (done): `brew install --cask andrew-bierman/tap/rex-chat` installs `Casks/rex-chat.rb` from `andrew-bierman/homebrew-tap`, and the tap's hourly `sync-rex-chat.yml` workflow keeps it current with new GitHub Releases.
- **Prebuilt `rat-chat` & `rat-service` binaries**: Attach compiled `rat-chat` and `rat-service` release artifacts (macOS arm64 and Linux x86_64) alongside `Rat.zip` and `rat-rex-owner-*` so Amber and Linux users do not need Rust 1.89+ and Bun locally to install.
- **Ecosystem discovery**: Submit `andrew-bierman/rex-chat` to `rawnly/awesome-rex`.

### 2. Real-model ACP harness qualification

- **Standalone `Rat.app` real inference**: Complete real local-model qualification for OpenCode and close the launch queue tracked in [docs/ROADMAP.md](docs/ROADMAP.md).
- **Clean-Mac quarantine check**: Record direct browser/Finder download and first-launch verification with quarantine intact ([docs/RELEASING.md](docs/RELEASING.md#4-verify-the-final-archive-on-a-clean-mac)).
- **Broader harness receipts**: Graduate Claude Code, Codex, Gemini CLI, and Antigravity (`agy`) from synthetic-backend owner fixtures to real-inference receipts in [docs/ACP-HARNESS-MATRIX.md](docs/ACP-HARNESS-MATRIX.md).

### 3. Live TUI Mirror & remote clients

- **Mirror fidelity**: Improve transcript parsing, ANSI/prompt noise filtering, and turn-boundary detection across TUI coding agents (`agy`, `claude`, `codex`, `opencode`, `gemini`, `pi`, `copilot`, and custom presets).
- **Remote Rex panes (`ssh = true`)**: Harden remote session discovery and mirror/ACP launch flows across multi-host Rex setups.
- **Remote native clients (`rat-service`)**: Stabilize `/v1/*` session lifecycle, push/permission event ergonomics, and Tailscale Serve onboarding for macOS/iOS/iPadOS clients ([docs/HTTP-API.md](docs/HTTP-API.md)).

### 4. Native in-pane macOS hosting (upstream-gated)

- Revisit SwiftUI in-pane hosting via `terminal-app` ([docs/TERMINAL-APP-PANEL.md](docs/TERMINAL-APP-PANEL.md)) once Rex provides an authoritative logical-tab-to-native-window binding and atomic focus-validated input dispatch. Until then, PixelGUI (`rex-chat`) and standalone `Rat.app` remain the supported surfaces.
