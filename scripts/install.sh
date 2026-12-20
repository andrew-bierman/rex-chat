#!/bin/bash
set -euo pipefail
die() { echo "Rat: $*" >&2; exit 1; }
exists() { [[ -e $1 || -L $1 ]]; }
verify() {
  local app=$1
  [[ -d $app && ! -L $app && -f $app/Contents/MacOS/Rat ]] || die "Invalid bundle at $app"
  codesign --verify --deep --strict -R='anchor apple generic and identifier "com.andrewbierman.rat" and certificate leaf[subject.OU] = "666HGMV2LU" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists' "$app"
  lipo "$app/Contents/MacOS/Rat" -verify_arch arm64
  xcrun stapler validate "$app"
  spctl --assess --type execute "$app"
}

usage() { die "Usage: install.sh [install|upgrade|rollback|uninstall]"; }

main() {
  [[ $# -le 1 ]] || usage
  action=${1-install}
  case $action in
    install|upgrade|rollback|uninstall) ;;
    *) usage ;;
  esac
  [[ $(uname -s) == Darwin && $(uname -m) == arm64 ]] || die "Requires native Apple silicon macOS"
  [[ ${HOME:-} == /* && $HOME != / ]] || die "Invalid home directory"
  apps="$HOME/Applications"
  current="$apps/Rat.app"
  previous="$apps/.Rat-previous.app"
  stage="$apps/.rat-install"
  mkdir -p "$apps"
  mkdir -m 700 "$stage" || die "Check for an active or interrupted install at $stage"
  committed=no
  rotating=no
  trap cleanup EXIT
  trap 'exit 1' INT HUP TERM

  if exists "$current"; then
    verify "$current"
  elif exists "$previous" || [[ $action != install ]]; then
    die "No current Rat.app. Check $apps before installing."
  fi
  if exists "$previous"; then verify "$previous"; fi
  case $action in
    uninstall)
      mv "$current" "$stage/current"
      if exists "$previous"; then mv "$previous" "$stage/previous"; fi
      ;;
    rollback)
      exists "$previous" || die "No previous install"
      mv "$current" "$stage/current"
      mv "$previous" "$current"
      ;;
    install|upgrade)
      # Advance both pins only after verifying the new architecture receipt.
      base=https://github.com/andrew-bierman/rex-chat/releases/download/v0.5.0
      pin=480b5810237cca1a76db53e0afca6b0a4c2c26baab14b910748d89f3530e6241
      for asset in Rat.zip Rat.zip.sha256; do
        curl --disable --proto '=https' -fsSL "$base/$asset" -o "$stage/$asset"
      done
      [[ $(cat "$stage/Rat.zip.sha256") == "$pin  Rat.zip" ]] || die "Unexpected release checksum"
      digest=$(shasum -a 256 "$stage/Rat.zip")
      [[ ${digest%% *} == "$pin" ]] || die "Archive checksum mismatch"
      ditto -x -k "$stage/Rat.zip" "$stage"
      verify "$stage/Rat.app"
      if exists "$current"; then
        if diff -qr "$current" "$stage/Rat.app" >/dev/null; then
          echo "Already installed at $current"
          return
        fi
        if exists "$previous"; then mv "$previous" "$stage/previous"; fi
        rotating=yes
        mv "$current" "$previous"
      fi
      mv "$stage/Rat.app" "$current"
      ;;
  esac
  committed=yes
  echo "Rat $action complete in $apps"
}

cleanup() {
  if [[ $committed != yes ]]; then
    if ! exists "$current"; then
      if exists "$stage/current"; then
        mv "$stage/current" "$current" || return 1
      elif [[ $rotating == yes ]] && exists "$previous"; then
        mv "$previous" "$current" || return 1
      fi
    fi
    if exists "$stage/previous"; then mv "$stage/previous" "$previous" || return 1; fi
  fi
  rm -rf "$stage"
}

main "$@"
