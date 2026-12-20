#!/bin/bash
set -euo pipefail
installer=$(cd "$(dirname "$0")" && pwd)/install.sh
root=$(mktemp -d "${TMPDIR:-$HOME/.cache}/rat-test.XXXXXXXX")
trap 'rm -rf "$root"' EXIT
export HOME="$root/home with spaces" PATH="$root/bin:$PATH"
mkdir -p "$HOME" "$root/bin"
app="$HOME/Applications/Rat.app"
cat > "$root/bin/tool" <<'STUB'
#!/bin/bash
set -eu
tool=${0##*/}
if [[ $tool == "${FAIL:-}" && "$*" == */.rat-install/* ]]; then exit 1; fi
hash=480b5810237cca1a76db53e0afca6b0a4c2c26baab14b910748d89f3530e6241
case $tool in
  mv)
    if [[ ${FAIL_SWAP:-} == yes && $1 == */.rat-install/Rat.app ]]; then exit 1; fi
    exec /bin/mv "$@" ;;
  uname) [[ $1 == -s ]] && echo Darwin || echo "${ARCH:-arm64}" ;;
  curl)
    while [[ $1 != -o ]]; do shift; done
    case $2 in
      *.sha256) echo "${SUM:-$hash}  Rat.zip" > "$2" ;;
      *) echo "$BUILD" > "$2" ;;
    esac ;;
  shasum) echo "${DIGEST:-$hash}  Rat.zip" ;;
  ditto) mkdir -p "$4/Rat.app/Contents/MacOS"; cp "$3" "$4/Rat.app/Contents/MacOS/Rat" ;;
  codesign) [[ "$*" == *666HGMV2LU* && "$*" == *com.andrewbierman.rat* && "$*" == *'--strict'* ]] ;;
  lipo) [[ "$*" == *arm64* ]] ;;
  xcrun) [[ "$*" == 'stapler validate '* ]] ;;
  spctl) [[ "$*" == *--assess* ]] ;;
esac
STUB
chmod +x "$root/bin/tool"
for cmd in mv uname curl shasum ditto codesign lipo xcrun spctl; do ln -s tool "$root/bin/$cmd"; done
refuse() {
  if env "$@" bash "$installer" upgrade >/dev/null 2>&1; then echo "accepted $*"; exit 1; fi
  [[ $(cat "$app/Contents/MacOS/Rat") == new ]]
}
export BUILD=old
bash "$installer"
[[ $(cat "$app/Contents/MacOS/Rat") == old ]]
export BUILD=new
bash "$installer" upgrade
bash "$installer" upgrade
export BUILD=bad
refuse FAIL_SWAP=yes committed=yes
refuse ARCH=x86_64
refuse SUM=wrong
refuse DIGEST=wrong
for cmd in curl ditto codesign lipo xcrun spctl; do refuse FAIL="$cmd"; done
bash "$installer" rollback
[[ $(cat "$app/Contents/MacOS/Rat") == old ]]
bash "$installer" uninstall
[[ ! -e "$app" ]]
mkdir "$app"
if bash "$installer" uninstall 2>/dev/null; then exit 1; fi
[[ -d "$app" ]]
echo "Installer tests passed"
