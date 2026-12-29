#!/bin/bash
# Checks fail-closed launcher behavior and two native launch plans on a private Rex server.
# Usage: scripts/test-terminal-app-panel.sh /absolute/path/to/built/Rat
set -euo pipefail
umask 077
[[ $# == 1 && $1 == /* && -x $1 ]] || { echo "Pass the absolute path to the built Rat executable." >&2; exit 2; }
repo=$(cd -P "$(dirname "$0")/.." && pwd)
rex_bin=$(command -v rex)
python_bin=$(command -v python3)
root=$(mktemp -d /private/tmp/rat-ta.XXXXXX)
server_pid=
cleanup() {
  if [[ -n $server_pid ]]; then
    kill -TERM "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  rm -rf -- "$root"
}
trap cleanup EXIT
mkdir -p "$root/Rat Fixture.app/Contents/MacOS" "$root/home" "$root/xdg"
bundle="$root/Rat Fixture.app"
rat="$bundle/Contents/MacOS/Rat"
cp "$1" "$rat"
cp "$repo/scripts/Info.plist" "$bundle/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier com.andrewbierman.rat.fixture.$(uuidgen)" "$bundle/Contents/Info.plist"
endpoint="unix://$root/rex.sock"
cp "$repo/rex/rat_terminal_app.lua" "$root/rat_terminal_app.lua"
cat > "$root/fixture host" <<HOST
#!/bin/bash
touch "$root/host-was-started"
exit 99
HOST
chmod 700 "$root/fixture host"
"$python_bin" - "$root" "$endpoint" "$rex_bin" "$rat" <<'PY'
import json
import pathlib
import sys

root, endpoint, rex, rat = sys.argv[1:]
root = pathlib.Path(root)
config = {
    "terminalApp": str(root / "fixture host"), "rex": rex, "endpoint": endpoint,
    "ownerRoot": str(root / "owners"), "ownerBinary": "/usr/bin/true",
    "agent": ["/usr/bin/true"], "workingDirectory": str(root),
}
config_path = root / "panel config.json"
config_path.write_text(json.dumps(config))
bad_config = dict(config, terminalApp=str(root / "missing"))
(root / "bad config.json").write_text(json.dumps(bad_config))
wrong_server = dict(config, endpoint=f"unix://{root}/missing.sock")
(root / "wrong server.json").write_text(json.dumps(wrong_server))
(root / "init.lua").write_text(
    'require("rat_terminal_app"){rat=' + json.dumps(rat) +
    ',panel_config=' + json.dumps(str(config_path)) + '}\n'
)
PY

isolated() {
  env -i PATH=/usr/bin:/bin HOME="$root/home" TMPDIR="$root" XDG_CONFIG_HOME="$root/xdg" "$@"
}
rx() {
  isolated "$rex_bin" --autostart=false -S "$endpoint" "$@"
}
(exec env -i PATH=/usr/bin:/bin HOME="$root/home" TMPDIR="$root" XDG_CONFIG_HOME="$root/xdg" \
  "$rex_bin" --autostart=false server run --listen "$endpoint" --socket-mode 0600 \
  --state-dir "$root/state" --restore=false --config "$root/init.lua" --no-fs) > "$root/server.log" 2>&1 &
server_pid=$!
for ((attempt=0; attempt<60; attempt++)); do
  [[ -S $root/rex.sock ]] && break
  kill -0 "$server_pid" 2>/dev/null || { cat "$root/server.log"; exit 1; }
  sleep .1
done
[[ -S $root/rex.sock ]]
identity=$(rx whoami --json)
if ! jq -e --arg endpoint "$endpoint" --argjson pid "$server_pid" \
  '.endpoint==$endpoint and .pid==$pid and .session_count==0' <<< "$identity" >/dev/null; then
  jq '{endpoint,pid,session_count}' <<< "$identity" >&2
  cat "$root/server.log" >&2
  exit 1
fi
created=$(rx new Rat-fixture --shell=none --json -- /bin/sleep 120)
sid=$(jq -er '.session_id' <<< "$created")
anchor=$(jq -er '.initial_windows[0].block_ids[0]' <<< "$created")

assert_pane() {
  local session=$1 block=$2 expected=$3 output
  for ((attempt=0; attempt<60; attempt++)); do
    output=$(rx capture -s "$session" -b "$block" --trim --unwrap)
    if [[ $output == *"$expected"* ]]; then return; fi
    sleep .1
  done
  printf 'Expected %s, got:\n%s\n' "$expected" "$output" >&2
  return 1
}
doctor=$(rx split -s "$sid" -b "$anchor" --keep-open --json -- "$rat" terminal-app-doctor "$root/bad config.json")
assert_pane "$sid" "$(jq -er '.block_ids[0]' <<< "$doctor")" 'Configure the absolute path'
[[ ! -e $root/host-was-started ]]
echo "PASS: doctor rejected the missing host before execution"
wrong_server=$(rx split -s "$sid" -b "$anchor" --keep-open --json -- "$rat" terminal-app-doctor "$root/wrong server.json")
assert_pane "$sid" "$(jq -er '.block_ids[0]' <<< "$wrong_server")" 'configured local Rex server'
[[ ! -e $root/host-was-started ]]
echo "PASS: doctor rejected a pane outside the configured socket"

expect_blocked() {
  local session=$1 anchor_block=$2 mode=$3 result
  shift 3
  result=$(rx "do" -s "$session" -b "$anchor_block" "rat_terminal_app_$mode" "$@" --json)
  assert_pane "$session" "$(jq -er '.block_ids[0]' <<< "$result")" 'authoritative native host-window binding'
}

extra_tab=$(rx window new -s "$sid" OtherLogicallyPossibleTab --shell=none --json -- /bin/sleep 120)
other_anchor=$(jq -er '.block_ids[0]' <<< "$extra_tab")
other_window=$(jq -er '.window_id' <<< "$extra_tab")
marker="Rat-GUI-$(uuidgen)"
rx window rename -s "$sid" "$other_window" "$marker"
rx window focus -s "$sid" "$other_window"
rx session inspect "$sid" --json | jq -e --arg window "$other_window" --arg block "$other_anchor" --arg marker "$marker" '
  .active_window_id == $window and
  ([.windows[] | select(.label == $marker) | [.window_id, .focused_block_id]] == [[$window, $block]])
' >/dev/null
echo "PASS: selected logical tab carried the unique disposable marker and exact focused block"
expect_blocked "$sid" "$anchor" new
expect_blocked "$sid" "$other_anchor" reopen owner=exact-owner session=session:exact block=block:exact 'acp=acp id & literal'
[[ ! -e $root/host-was-started ]]
echo "PASS: New and Reopen refused when the socket exposed multiple Rex tabs but no native host-window binding"

other=$(rx new Rat-second-fixture --shell=none --json -- /bin/sleep 120)
other_session=$(jq -er '.session_id' <<< "$other")
other_block=$(jq -er '.initial_windows[0].block_ids[0]' <<< "$other")
first_plan=$(rx split -s "$sid" -b "$anchor" --keep-open --json -- "$rat" terminal-app-plan "$root/panel config.json" \
  reopen exact-owner session:exact block:exact 'acp id & literal')
second_plan=$(rx split -s "$other_session" -b "$other_block" --keep-open --json -- "$rat" terminal-app-plan "$root/panel config.json" \
  reopen other-owner session:other block:other 'other acp id')
first_plan_block=$(jq -er '.block_ids[0]' <<< "$first_plan")
second_plan_block=$(jq -er '.block_ids[0]' <<< "$second_plan")
assert_pane "$sid" "$first_plan_block" '--rat-terminal-app='
assert_pane "$other_session" "$second_plan_block" '--rat-terminal-app='
rx capture -s "$sid" -b "$first_plan_block" --trim --unwrap > "$root/first-plan"
rx capture -s "$other_session" -b "$second_plan_block" --trim --unwrap > "$root/second-plan"
"$python_bin" - "$root" "$bundle" <<'PYTEST'
import base64
import hashlib
import json
import pathlib
import sys

root = pathlib.Path(sys.argv[1])
app = sys.argv[2]
config = root / "panel config.json"
tokens = set()
for name, expected in (
    ("first-plan", ("exact-owner", "session:exact", "block:exact", "acp id & literal")),
    ("second-plan", ("other-owner", "session:other", "block:other", "other acp id")),
):
    open_cmd, new, window, title, bundle, separator, argument = json.loads((root / name).read_text())
    assert (open_cmd, new, window, bundle, separator) == ("open", "--new-instance", "--window", app, "--")
    flag, encoded = argument.split("=", 1)
    launch = json.loads(base64.b64decode(encoded))
    assert base64.b64decode(launch["configurationDigest"]) == hashlib.sha256(config.read_bytes()).digest()
    request = launch["request"]
    assert flag == "--rat-terminal-app" and title == "Rat Panel " + request["token"].upper()
    assert request["configuration"] == str(config)
    assert request["mode"] == {"reopen": dict(zip(("owner", "session", "block", "acp"), expected))}
    tokens.add(request["token"])
assert len(tokens) == 2
PYTEST
[[ ! -e $root/host-was-started ]]
echo "PASS: two isolated Rex sessions produced different Rat window titles and exact owner IDs"

rx session inspect "$sid" --json | jq '{rex_tabs:(.windows|length), first_tab_fields:(.windows[0]|keys)}'
rx client ls --json | jq -e '[.clients[]|select(.info.kind=="app")]|length==0' >/dev/null
echo "GUI receipt: private Rex socket was verified and had zero app clients; no native binding or pixels exercised"
