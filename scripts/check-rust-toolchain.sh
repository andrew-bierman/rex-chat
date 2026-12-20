#!/usr/bin/env bash
# Check the Rust toolchain pin for rust/rat-core:
# - rust-toolchain.toml at the repo root pins an exact x.y.z release,
# - the pin is at least rat-core's rust-version (MSRV),
# - no nested toolchain file overrides it, and no workflow installs a different version.
set -euo pipefail
cd "$(dirname "$0")/.."
pin=$(sed -n 's/^channel = "\(.*\)"/\1/p' rust-toolchain.toml)
msrv=$(sed -n 's/^rust-version = "\(.*\)"/\1/p' rust/rat-core/Cargo.toml)
echo "rust-toolchain.toml=$pin rat-core rust-version=$msrv"
fail() { echo "check-rust-toolchain: $*" >&2; exit 1; }
[[ $pin =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "channel must be an exact x.y.z release, got '$pin'"
[ -n "$msrv" ] || fail "rust/rat-core/Cargo.toml has no rust-version"
[ "$(printf '%s\n%s\n' "$msrv" "$pin" | sort -V | head -1)" = "$msrv" ] || fail "pin $pin is older than rust-version $msrv"
nested=$(find rust -name 'rust-toolchain' -o -name 'rust-toolchain.toml' | head -1)
[ -z "$nested" ] || fail "$nested would override the root pin for commands run inside it"
other=$(grep -rhoE 'dtolnay/rust-toolchain@[0-9.]+' .github/workflows | grep -v "@$pin\$" || true)
[ -z "$other" ] || fail "workflow installs a different toolchain: $other"
