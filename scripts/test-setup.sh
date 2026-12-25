#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
# Default under ~/.cache like the other test scripts; /tmp is RAM-backed on Linux.
tmp_root="${TMPDIR:-$HOME/.cache/rat/tmp}"
mkdir -p "$tmp_root"
fixture="$(mktemp -d "$tmp_root/rat-setup-test.XXXXXX")"
trap 'rm -rf "$fixture"' EXIT
checkout="$fixture/checkout with spaces"
mkdir -p "$checkout/scripts" "$fixture/bin"
cp scripts/{setup,check-setup,build-app,launch-acp}.sh "$checkout/scripts/"
export RAT_SETUP_TRACE="$fixture/trace"
unset RAT_REX REX_BLOCK

cat > "$fixture/bin/fake-tool" <<'TOOL'
#!/bin/bash
case ${0##*/} in
  uname) printf '%s\n' "${FAKE_OS:-Darwin}" ;;
  sw_vers) printf '14.0\n' ;;
  xcode-select) [[ ${FAKE_TOOLS:-1} == 1 ]] ;;
  swift)
    if [[ $1 == --version ]]; then
      printf 'Apple Swift version %s\n' "${FAKE_SWIFT:-5.9}"
    else
      printf 'build\n' >> "$RAT_SETUP_TRACE"
      exit 42
    fi
    ;;
  cargo)
    if [[ $1 == --version ]]; then
      printf 'cargo 1.89.0\n'
    else
      [[ " $* " == *' --locked '* && " $* " == *' --bin rat-rex-owner '* ]] || exit 44
      printf 'cargo-build\n' >> "$RAT_SETUP_TRACE"
      exit 41
    fi
    ;;
  rustc) printf 'rustc %s\n' "${FAKE_RUST:-1.89.0}" ;;
  codex) printf 'codex-cli %s\n' "${FAKE_CODEX:-0.166.0}" ;;
  rex) [[ $* == 'whoami --help' ]] ;;
  open) [[ $# -eq 1 ]] || exit 43; printf 'open %s\n' "$*" >> "$RAT_SETUP_TRACE" ;;
esac
TOOL
chmod +x "$fixture/bin/fake-tool"
for tool in bash cat chmod dirname env grep ln mkdir rm unlink; do
  ln -s "$(type -P "$tool")" "$fixture/bin/$tool"
done
export PATH="$fixture/bin"
for tool in uname sw_vers xcode-select swift rex open; do
  ln -s fake-tool "$fixture/bin/$tool"
done

expect() {
  local expected=$1 message=$2 status=0
  shift 2
  "$@" > "$fixture/output" 2>&1 || status=$?
  if [[ $status != "$expected" ]] || ! grep -Fq -- "$message" "$fixture/output"; then
    printf 'Expected status %s and message %s, got status %s\n' "$expected" "$message" "$status" >&2
    cat "$fixture/output" >&2
    exit 1
  fi
}

cd -P "$checkout"
checkout=$PWD
expect 2 'Usage:' scripts/setup.sh --open extra
expect 2 'Usage:' scripts/setup.sh --pane-config
expect 2 'Usage:' scripts/setup.sh --pane-config relative.json
expect 1 'requires macOS' env FAKE_OS=Linux scripts/setup.sh --open
expect 1 'selected Apple developer tools' env FAKE_TOOLS=0 scripts/setup.sh --open
expect 1 'Swift 5.9 or later' env FAKE_SWIFT=5.8 scripts/setup.sh --open
if command -v codex >/dev/null; then
  printf 'Expected Codex to be absent from the fixture PATH.\n' >&2
  exit 1
fi
expect 0 'OK      Rex CLI' scripts/check-setup.sh
expect 1 'Codex CLI 0.166 or later' scripts/check-setup.sh --legacy-codex
expect 1 'working Cargo and Rust' scripts/setup.sh --with-acp --open
expect 2 'absolute path' scripts/launch-acp.sh -- relative-agent
expect 1 'Missing packaged owner' scripts/launch-acp.sh -- /bin/sh
expect 1 'Rex CLI with whoami' env RAT_REX=/missing/rex scripts/setup.sh --open
expect 1 'live Rex pane' env REX_BLOCK=fixture scripts/check-setup.sh --in-rex
ln -s "$fixture" dist
expect 1 'Symlink found at dist' scripts/setup.sh --open
unlink dist
[[ ! -e $RAT_SETUP_TRACE && ! -e .build && ! -e dist ]]

expect 42 'OK      Rex CLI' scripts/setup.sh --open
[[ $(cat "$RAT_SETUP_TRACE") == build ]]

ln -s fake-tool "$fixture/bin/cargo"
ln -s fake-tool "$fixture/bin/rustc"
expect 1 'working Cargo and Rust' env FAKE_RUST=1.88.0 scripts/setup.sh --with-acp
: > "$RAT_SETUP_TRACE"
expect 41 'OK      cargo' scripts/setup.sh --with-acp --open
[[ $(cat "$RAT_SETUP_TRACE") == cargo-build ]]

# Stub a successful packaging step to test launch dispatch without opening a GUI.
cat > scripts/build-app.sh <<'BUILD'
#!/bin/bash
printf 'packaged\n' >> "$RAT_SETUP_TRACE"
BUILD
: > "$RAT_SETUP_TRACE"
expect 0 'OK      Rex CLI' scripts/setup.sh
[[ $(cat "$RAT_SETUP_TRACE") == packaged ]]
: > "$RAT_SETUP_TRACE"
expect 0 'OK      Rex CLI' scripts/setup.sh --open
[[ $(cat "$RAT_SETUP_TRACE") == "packaged"$'\n'"open $checkout/dist/Rat.app" ]]
cat > scripts/rat-pane <<'PANE'
#!/bin/bash
[[ $# -eq 3 && $1 == --config && $3 == doctor ]] || exit 45
printf 'doctor %s\n' "$2" >> "$RAT_SETUP_TRACE"
exit 46
PANE
chmod +x scripts/rat-pane
: > "$RAT_SETUP_TRACE"
expect 46 'OK      cargo' scripts/setup.sh --pane-config "$checkout/pane config.json" --open
[[ $(cat "$RAT_SETUP_TRACE") == "packaged"$'\n'"doctor $checkout/pane config.json" ]]
ln -s fake-tool "$fixture/bin/codex"
expect 1 'Codex CLI 0.166 or later' env FAKE_CODEX=0.165.9 scripts/check-setup.sh --legacy-codex
expect 0 'OK      codex-cli 0.166.0' scripts/check-setup.sh --legacy-codex
expect 1 'live Rex pane' env REX_BLOCK=fixture scripts/check-setup.sh --legacy-codex --in-rex
printf 'Setup checks passed.\n'
