#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# Without PREFIX this is a development build: keep it off PATH and leave the runtime setup alone.
SKIP_PIXEL_SETUP=0
[[ -n "${PREFIX:-}" ]] || SKIP_PIXEL_SETUP=1
PREFIX="${PREFIX:-$ROOT/.dev/bin}"

for arg in "$@"; do
  case "$arg" in
    --skip-pixel-setup)
      SKIP_PIXEL_SETUP=1
      ;;
    -h|--help)
      cat <<'EOF'
Usage: scripts/install-local.sh [--skip-pixel-setup]

Builds rat-rex-owner, rat-chat-web, and rat-chat from source and installs
rat-rex-owner, rat-chat, rex-chat (symlink), and pixel-app.cjs into PREFIX.
Without PREFIX it is a development build in .dev/bin and `rat-chat setup` is
skipped; with PREFIX, setup runs unless --skip-pixel-setup is passed.
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

command -v cargo >/dev/null 2>&1 || { echo "cargo is required on PATH" >&2; exit 1; }
command -v bun >/dev/null 2>&1 || { echo "bun is required on PATH" >&2; exit 1; }

cd "$ROOT"
LOCAL_TMP="$ROOT/packages/rat-chat/.tmp"
mkdir -p "$LOCAL_TMP"
trap 'rm -rf "$LOCAL_TMP"' EXIT
# Pin the target dir: the install step below copies from this exact path, so a
# CARGO_TARGET_DIR or [build] target-dir override would otherwise install
# whatever stale binary an earlier build left here.
cargo build --release --jobs "${CARGO_BUILD_JOBS:-3}" --manifest-path rust/rat-core/Cargo.toml --target-dir "$ROOT/rust/rat-core/target" --locked --features acp-wire --bin rat-rex-owner
TMPDIR="$LOCAL_TMP" bun install --frozen-lockfile --cwd packages/rat-chat-web
bun run --cwd packages/rat-chat-web build
TMPDIR="$LOCAL_TMP" bun install --frozen-lockfile --cwd packages/rat-chat
bun run --cwd packages/rat-chat build

mkdir -p "$PREFIX"
install -m 755 "$ROOT/rust/rat-core/target/release/rat-rex-owner" "$PREFIX/rat-rex-owner"
install -m 755 "$ROOT/packages/rat-chat/dist/rat-chat" "$PREFIX/rat-chat"
install -m 644 "$ROOT/packages/rat-chat/dist/pixel-app.cjs" "$PREFIX/pixel-app.cjs"
ln -sf rat-chat "$PREFIX/rex-chat"

if [[ "$SKIP_PIXEL_SETUP" -eq 0 ]]; then
  "$PREFIX/rat-chat" setup
fi

echo "Installed rex-chat, rat-chat, pixel-app.cjs, and rat-rex-owner into $PREFIX"
