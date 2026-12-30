#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
export TMPDIR="${TMPDIR:-$HOME/.cache/rat-pixel/tmp}"
mkdir -p "$TMPDIR"

lua_bin=""
if command -v luajit >/dev/null 2>&1; then
  lua_bin="$(command -v luajit)"
elif command -v lua >/dev/null 2>&1; then
  lua_bin="$(command -v lua)"
else
  echo "Neither luajit nor lua found on PATH" >&2
  exit 1
fi

scratch="$(mktemp -d "$TMPDIR/rex-pane-test.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT

# 1. Create stub rat-chat binary in PATH and in Amber .amber/bin
mkdir -p "$scratch/path_bin" "$scratch/amber/bin" "$scratch/home/.local/share/rex/plugins/.amber/bin"
cat > "$scratch/path_bin/rat-chat" <<'EOF'
#!/bin/sh
exit 0
EOF
chmod +x "$scratch/path_bin/rat-chat"
cp "$scratch/path_bin/rat-chat" "$scratch/path_bin/rat-rex-owner"
cp "$scratch/path_bin/rat-chat" "$scratch/path_bin/opencode"
cp "$scratch/path_bin/rat-chat" "$scratch/amber/bin/rat-chat"
cp "$scratch/path_bin/rat-chat" "$scratch/amber/bin/rat-rex-owner"
cp "$scratch/path_bin/rat-chat" "$scratch/amber/bin/opencode"
cp "$scratch/path_bin/rat-chat" "$scratch/home/.local/share/rex/plugins/.amber/bin/rat-chat"
cp "$scratch/path_bin/rat-chat" "$scratch/explicit-rat-chat"

# 2. Test rex/rat_pane.lua in pixel mode, auto mode, init.lua, and rex/rex-chat.lua
env -i \
  HOME="$scratch/home" \
  PATH="$scratch/path_bin:/usr/bin:/bin" \
  TMPDIR="$TMPDIR" \
  "$lua_bin" - "$repo_root" "$scratch" <<'LUA'
local repo_root, scratch = arg[1], arg[2]
package.path = repo_root .. "/rex/?.lua;" .. package.path

local actions = {}
local calls = {}
rex = {
  action = function(spec) actions[spec.name] = spec end,
  call = function(method, params)
    calls[#calls + 1] = { method = method, params = params }
    return { ok = true }, nil
  end,
  layout = { block = function(spec) return { block = spec } end },
  session = { new_window = function(spec) return spec, nil end },
}

local rat_pane = dofile(repo_root .. "/rex/rat_pane.lua")
local local_ctx = { session_id = "s1", block_id = "b1" }
local remote_ctx = { session_id = "s1", block_id = "b1", server = "ssh-box" }

-- Case A: pixel mode with explicit bin, transparent=true, ssh=true
rat_pane({
  renderer = "pixel",
  bin = scratch .. "/explicit-rat-chat",
  transparent = true,
  ssh = true,
  owner = "/opt/bin/rat-rex-owner",
  agent = { "/opt/bin/opencode", "acp" },
})
assert(actions.rex_chat_new and actions.rex_chat_new.title == "Chat: New ACP Pane")
assert(actions.rex_chat_open and actions.rex_chat_open.title == "Chat: Reopen ACP Pane")

actions.rex_chat_new.run(remote_ctx, { state = "/tmp_state/s1" })
assert(calls[#calls].method == "session.new_layer", "rex_chat_new should default to floating panel")
assert(calls[#calls].params.layout.block.options.shell == "none", "expected shell = none")
assert(calls[#calls].params.layout.block.options.exit.on_completion == false, "expected exit.on_completion = false")
local cmd = calls[#calls].params.layout.block.options.command
assert(cmd[1] == scratch .. "/explicit-rat-chat", "expected explicit bin")
assert(cmd[2] == "new" and cmd[3] == "/tmp_state/s1")
assert(cmd[4] == "--owner" and cmd[5] == "/opt/bin/rat-rex-owner")
assert(cmd[6] == "--origin-block" and cmd[7] == "b1")
assert(cmd[8] == "--transparent")
assert(cmd[9] == "--" and cmd[10] == "/opt/bin/opencode" and cmd[11] == "acp")

actions.rex_chat_open.run(local_ctx, { state = "/tmp_state/s1" })
local open_cmd = calls[#calls].params.layout.block.options.command
assert(open_cmd[1] == scratch .. "/explicit-rat-chat")
assert(open_cmd[2] == "open" and open_cmd[3] == "/tmp_state/s1")
assert(open_cmd[4] == "--owner" and open_cmd[5] == "/opt/bin/rat-rex-owner")
assert(open_cmd[6] == "--origin-block" and open_cmd[7] == "b1")
assert(open_cmd[8] == "--transparent" and open_cmd[9] == nil)

-- Case A2: removed dead stub


-- Case B: pixel mode without ssh rejects remote ctx.server
rat_pane({ renderer = "pixel", bin = scratch .. "/explicit-rat-chat" })
local ok_remote, err_remote = pcall(actions.rex_chat_new.run, remote_ctx, { state = "/tmp_state/s2" })
assert(not ok_remote and tostring(err_remote):find("Choose a local Rex terminal pane", 1, true))

-- Case C: auto mode finds rat-chat on PATH
rat_pane({})
actions.rex_chat_new.run(local_ctx, { state = "/tmp_state/s3" })
assert(calls[#calls].params.layout.block.options.command[1] == scratch .. "/path_bin/rat-chat")

-- Case D: init.lua loads cleanly and exposes only rex_chat, rex_chat_new, rex_chat_open
actions = {}
local reg_counts = {}
rex.action = function(spec)
  actions[spec.name] = spec
  reg_counts[spec.name] = (reg_counts[spec.name] or 0) + 1
end
local mod = dofile(repo_root .. "/init.lua")
assert(type(mod) == "table" and type(mod.setup) == "function")
mod.setup({ transparent = true })
assert(actions.rex_chat, "rex_chat missing")
assert(actions.rex_chat.title == "Chat: Open (Focused Pane or Pick)")
assert(actions.rex_chat.category == "Chat")
assert(type(actions.rex_chat.description) == "string" and actions.rex_chat.description ~= "")
assert(type(actions.rex_chat.keywords) == "string" and actions.rex_chat.keywords:find("rex", 1, true) and actions.rex_chat.keywords:find("claude", 1, true))
assert(actions.rex_chat.args and actions.rex_chat.args.theme == "string?")
assert(actions.rex_chat_new and actions.rex_chat_new.title == "Chat: New ACP Pane" and actions.rex_chat_new.category == "Chat")
assert(actions.rex_chat_open and actions.rex_chat_open.title == "Chat: Reopen ACP Pane" and actions.rex_chat_open.category == "Chat")
assert(actions.rat_open_chat == nil, "rat_open_chat should not be registered")
assert(actions.rat_chat == nil, "rat_chat should not be registered")
assert(actions.rat_pane_new == nil, "rat_pane_new should not be registered")
assert(actions.rat_pane_open == nil, "rat_pane_open should not be registered")

-- Case E: rex/rex-chat.lua loads cleanly and registers only rex_chat, rex_chat_new, rex_chat_open
actions = {}
reg_counts = {}
local rex_chat_mod = dofile(repo_root .. "/rex/rex-chat.lua")
assert(type(rex_chat_mod) == "table" and type(rex_chat_mod.setup) == "function")
rex_chat_mod.setup({ transparent = true })
assert(actions.rex_chat and actions.rex_chat_atuin == nil and actions.rex_chat_new and actions.rex_chat_open)
local total_registered = 0
for name, count in pairs(reg_counts) do
  assert(
    name == "rex_chat" or name == "rex_chat_new" or name == "rex_chat_open",
    "unexpected action: " .. tostring(name)
  )
  assert(count == 1, "expected " .. name .. " registered once, got " .. tostring(count))
  total_registered = total_registered + 1
end
assert(total_registered == 3, "expected exactly 3 actions, got " .. tostring(total_registered))
LUA
echo "PASS: pixel mode, ssh/transparent, init.lua, rex-chat.lua"

# 3. Test Amber .amber/bin discovery when rat-chat is NOT on PATH
env -i \
  HOME="$scratch/home" \
  PATH="/usr/bin:/bin" \
  AMBER_PREFIX="$scratch/amber" \
  TMPDIR="$TMPDIR" \
  "$lua_bin" - "$repo_root" "$scratch" <<'LUA'
local repo_root, scratch = arg[1], arg[2]
local actions, calls = {}, {}
rex = {
  action = function(spec) actions[spec.name] = spec end,
  call = function(method, params)
    calls[#calls + 1] = { method = method, params = params }
    return { ok = true }, nil
  end,
}
local rat_pane = dofile(repo_root .. "/rex/rat_pane.lua")
rat_pane({})
actions.rex_chat_new.run({ session_id = "s1", block_id = "b1" }, { state = "/tmp_state/amber" })
assert(calls[#calls].params.layout.block.options.command[1] == scratch .. "/amber/bin/rat-chat")
LUA
echo "PASS: Amber .amber/bin discovery"

# Clean Case A2 stub comment
# 4. Test focus-aware rex_chat action, binary fallbacks, panel placement, and picker
rm -f "$scratch/path_bin/rat-rex-owner" "$scratch/path_bin/opencode"
mkdir -p "$scratch/chat_home/.local/bin" "$scratch/chat_home/.local/share/mise/shims" "$scratch/xdg_data/rat-chat/sessions/existing_session"
cat > "$scratch/chat_home/.local/bin/opencode" <<'EOF'
#!/bin/sh
exit 0
EOF
chmod +x "$scratch/chat_home/.local/bin/opencode"
cp "$scratch/path_bin/rat-chat" "$scratch/chat_home/.local/bin/rat-rex-owner"
cp "$scratch/path_bin/rat-chat" "$scratch/path_bin/gemini"
cp "$scratch/path_bin/rat-chat" "$scratch/path_bin/pi-acp"
cp "$scratch/path_bin/rat-chat" "$scratch/path_bin/copilot"
cp "$scratch/path_bin/rat-chat" "$scratch/path_bin/my-acp-bin"
cp "$scratch/path_bin/rat-chat" "$scratch/path_bin/atuin"
cp "$scratch/path_bin/rat-chat" "$scratch/chat_home/.local/share/mise/shims/agy"
: > "$scratch/xdg_data/rat-chat/sessions/existing_session/sock"

env -i \
  HOME="$scratch/chat_home" \
  XDG_DATA_HOME="$scratch/xdg_data" \
  PATH="$scratch/path_bin:/usr/bin:/bin" \
  TMPDIR="$TMPDIR" \
  "$lua_bin" - "$repo_root" "$scratch" <<'LUA'
local repo_root, scratch = arg[1], arg[2]
local actions, calls = {}, {}
local block_procs = {
  ["block:oc"] = {
    foreground = { name = "opencode", argv0 = "/opt/bin/opencode" },
    cwd = "/Users/test/repo-a",
  },
  ["block:shell"] = {
    foreground = { name = "zsh", argv0 = "-zsh" },
    cwd = "/Users/test/repo-b",
  },
  ["block:gem"] = {
    child = { name = "gemini", argv0 = "gemini" },
    cwd = "/Users/test/repo-c",
  },
  ["block:agy-win"] = {
    foreground = { pid = 83292, name = "login" },
    child = { pid = 83292, name = "login" },
    cwd = "/Users/test/repo-agy",
  },
}
local view_tree = {
  windows = {
    {
      window_id = "window:1",
      label = "Canal AI | AGY",
      layers = {
        {
          blocks = {
            { block_id = "block:agy-win", flavor = "com.superlogical.terminal.shell" },
          },
        },
      },
    },
  },
  layout = {
    first = { block = { id = "block:shell", flavor = "com.superlogical.terminal.shell" } },
    second = { block = { id = "block:gem", flavor = "com.superlogical.terminal.shell" } },
  },
}
local pick_requests = {}
local next_pick = nil
local extra_saved_sessions = ""

rex = {
  action = function(spec) actions[spec.name] = spec end,
  call = function(method, params)
    calls[#calls + 1] = { method = method, params = params }
    if method == "session.view" then
      return view_tree, nil
    end
    if method == "block.method" then
      assert(params.flavor == "com.superlogical.terminal")
      if params.method == "size" then
        return { columns = 120, owner = "client:mac" }, nil
      end
      assert(params.method == "process")
      return block_procs[params.block_id], nil
    end
    return { ok = true }, nil
  end,
  block = {
    call = function(flavor, method, params)
      assert(flavor == "com.superlogical.terminal" and method == "process")
      return block_procs[params.block_id], nil
    end,
  },
  exec = function(argv, opts)
    if argv[1] == "ls" then
      return { stdout = "existing_session\n" .. extra_saved_sessions, status = 0 }, nil
    end
    if argv[1] == "ps" then
      return {
        stdout = "83292 55475 /usr/bin/login\n83293 83292 zsh\n83294 83293 /Users/test/.local/share/mise/shims/agy\n",
        status = 0,
      }, nil
    end
    if argv[1] and argv[1]:match("atuin$") and argv[2] == "threads" then
      return {
        stdout = '[{"atuin_id":"01a284d6ecb6755db9c88174d6333ead","session_id":"ses_d7b29134effeC3iSNv0zxOEkbk","harness":"opencode","title":"Board Beads Ralph Review","cwd":"/Users/test/board-beads","message_count":2}]',
        status = 0,
      }, nil
    end
    return { stdout = "", status = 0 }, nil
  end,
  json = {
    decode = function(str)
      if str:find("Board Beads Ralph Review", 1, true) then
        return {
          {
            atuin_id = "01a284d6ecb6755db9c88174d6333ead",
            session_id = "ses_d7b29134effeC3iSNv0zxOEkbk",
            harness = "opencode",
            title = "Board Beads Ralph Review",
            cwd = "/Users/test/board-beads",
            message_count = 2,
          },
        }
      end
      return {}
    end,
  },
  ui = {
    pick = function(spec)
      pick_requests[#pick_requests + 1] = spec
      return next_pick
    end,
  },
}

local rat_pane = dofile(repo_root .. "/rex/rat_pane.lua")
rat_pane({})
assert(actions.rex_chat and actions.rex_chat.title == "Chat: Open (Focused Pane or Pick)")

-- 5a: Focused on a running opencode TUI pane -> auto-launches `mirror` in session.new_layer
actions.rex_chat.run({ session_id = "s1", block_id = "block:oc" }, {})
local c1 = calls[#calls]
assert(c1.method == "session.new_layer", "expected session.new_layer, got " .. tostring(c1.method))
assert(c1.params.bounds[1] == 0.1 and c1.params.bounds[4] == 0.88)
assert(c1.params.layout.block.options.cwd == "/Users/test/repo-a")
local cmd1 = c1.params.layout.block.options.command
assert(cmd1[1] == scratch .. "/path_bin/rat-chat")
assert(cmd1[2] == "mirror")
assert(cmd1[3] == "--session" and cmd1[4] == "s1")
assert(cmd1[5] == "--block" and cmd1[6] == "block:oc")
assert(cmd1[7] == "--agent" and cmd1[8] == "opencode")
assert(cmd1[9] == "--cwd" and cmd1[10] == "/Users/test/repo-a")

-- 5b: Focused on a pane whose <state_dir>/sock already exists -> auto-launches `open <state_dir>` in session.new_layer
local existing_oc_sock_dir = scratch .. "/xdg_data/rat-chat/sessions/block_oc"
os.execute("mkdir -p '" .. existing_oc_sock_dir .. "' && : > '" .. existing_oc_sock_dir .. "/sock'")
actions.rex_chat.run({ session_id = "s1", block_id = "block:oc" }, {})
local c2 = calls[#calls]
assert(c2.method == "session.new_layer")
local cmd2 = c2.params.layout.block.options.command
assert(cmd2[2] == "open" and cmd2[3] == existing_oc_sock_dir)

-- 5c: Focused on a plain shell -> calls rex.ui.pick with existing sessions + running agent panes + new agent options
next_pick = nil
local cancel_res = actions.rex_chat.run({ session_id = "s1", block_id = "block:shell" }, {})
assert(cancel_res == nil, "cancel should return nil cleanly")
assert(#pick_requests == 1)
assert(pick_requests[1].title == "Rex Chat", "expected picker title Rex Chat")
local items = pick_requests[1].items
local has_attach, has_pane, has_agy_pane, has_atuin_thread, has_new_agy, has_new_oc, has_new_pi, has_new_copilot, has_new_gem, has_uninstalled = false, false, false, false, false, false, false, false, false, false
for _, item in ipairs(items) do
  assert(type(item.title) == "string" and item.title ~= "", "picker item missing title")
  assert(item.label == nil, "picker item should not use legacy label field")
  assert(item.icon == "terminal", "picker item missing terminal icon")
  assert(type(item.subtitle) == "string" and item.subtitle ~= "", "picker item missing subtitle")
  if item.id == "attach:" .. scratch .. "/xdg_data/rat-chat/sessions/existing_session" then
    assert(item.title == "Attach: existing_session")
    assert(item.detail == "live")
    has_attach = true
  end
  if item.id == "pane:s1:block:gem" then
    assert(item.title == "Pane: gemini (block:gem)")
    assert(item.subtitle == "/Users/test/repo-c")
    has_pane = true
  end
  if item.id == "pane:s1:block:agy-win" then
    assert(item.title == "Pane: agy — Canal AI | AGY")
    assert(item.subtitle == "/Users/test/repo-agy")
    has_agy_pane = true
  end
  if item.id == "new:agy" then
    assert(item.title == "+ New Antigravity (agy) ACP Chat")
    has_new_agy = true
  end
  if item.id == "new:opencode" then
    assert(item.title == "+ New OpenCode ACP Chat")
    has_new_oc = true
  end
  if item.id == "new:pi" then
    assert(item.title == "+ New Pi ACP Chat")
    has_new_pi = true
  end
  if item.id == "new:copilot" then
    assert(item.title == "+ New Copilot ACP Chat")
    has_new_copilot = true
  end
  if item.id == "new:gemini" then
    has_new_gem = true
  end
  if item.id == "new:kiro" or item.id == "new:vibe" or item.id == "new:cursor" or item.id == "new:qwen" then
    has_uninstalled = true
  end
end
assert(has_attach, "missing attach item in picker")
assert(has_pane, "missing running agent pane item in picker")
assert(has_agy_pane, "missing login-descendant agy pane item in picker")
assert(has_new_agy, "missing + New Antigravity (agy) ACP Chat item in picker")
assert(has_new_oc, "missing + New OpenCode ACP Chat item in picker")
assert(has_new_pi, "missing + New Pi ACP Chat item in picker")
assert(has_new_copilot, "missing + New Copilot ACP Chat item in picker")
assert(not has_new_gem, "unexpected + New Gemini ACP Chat item in picker")
assert(not has_uninstalled, "uninstalled built-in presets should not appear in picker")
assert(actions.rex_chat_atuin == nil, "rex_chat_atuin should be removed (Rex-only)")

-- Pick + New Antigravity (agy) ACP Chat -> launches mise shim agy acp
next_pick = { id = "new:agy" }
actions.rex_chat.run({ session_id = "s1", block_id = "block:shell" }, {})
local c_agy = calls[#calls].params.layout.block.options.command
assert(c_agy[8] == "--" and c_agy[9] == scratch .. "/chat_home/.local/share/mise/shims/agy" and c_agy[10] == "acp",
  "expected mise shim agy acp command")

-- Pick + New Copilot ACP Chat -> launches copilot --acp
next_pick = { id = "new:copilot" }
actions.rex_chat.run({ session_id = "s1", block_id = "block:shell" }, {})
local c_copilot = calls[#calls].params.layout.block.options.command
assert(c_copilot[8] == "--" and c_copilot[9] == scratch .. "/path_bin/copilot" and c_copilot[10] == "--acp",
  "expected copilot --acp command")

-- Pick the running gemini pane with placement="split" -> launches mirror in split
next_pick = { id = "pane:s1:block:gem" }
actions.rex_chat.run({ session_id = "s1", block_id = "block:shell" }, { placement = "split" })
local c3 = calls[#calls]
assert(c3.method == "session.new_split", "expected session.new_split when placement=split")
assert(c3.params.layout.block.options.cwd == "/Users/test/repo-c")
local cmd3 = c3.params.layout.block.options.command
assert(cmd3[2] == "mirror")
assert(cmd3[3] == "--session" and cmd3[4] == "s1")
assert(cmd3[5] == "--block" and cmd3[6] == "block:gem")
assert(cmd3[7] == "--agent" and cmd3[8] == "gemini")

-- 5d: --theme forwarding via options.theme and args.theme override
rat_pane({ theme = "tokyo-night" })
actions.rex_chat.run({ session_id = "s1", block_id = "block:oc" }, {})
local cmd_theme_opt = calls[#calls].params.layout.block.options.command
assert(cmd_theme_opt[4] == "--owner" and cmd_theme_opt[5] == scratch .. "/chat_home/.local/bin/rat-rex-owner")
assert(cmd_theme_opt[6] == "--origin-block" and cmd_theme_opt[7] == "block:oc")
assert(cmd_theme_opt[8] == "--theme" and cmd_theme_opt[9] == "tokyo-night", "expected options.theme forwarded")

actions.rex_chat.run({ session_id = "s1", block_id = "block:oc" }, { theme = "nord" })
local cmd_theme_arg = calls[#calls].params.layout.block.options.command
assert(cmd_theme_arg[4] == "--owner" and cmd_theme_arg[5] == scratch .. "/chat_home/.local/bin/rat-rex-owner")
assert(cmd_theme_arg[6] == "--origin-block" and cmd_theme_arg[7] == "block:oc")
assert(cmd_theme_arg[8] == "--theme" and cmd_theme_arg[9] == "nord", "expected args.theme override forwarded")

-- 5e: custom options.agents supports focus detection and picker entry
block_procs["block:custom"] = {
  foreground = { name = "my-tui", argv0 = "my-tui" },
  cwd = "/Users/test/repo-custom",
}
rat_pane({
  agents = {
    { key = "myagent", name = "MyAgent", command = { "my-acp-bin", "--serve" }, process = "my-tui" },
  },
})
actions.rex_chat.run({ session_id = "s1", block_id = "block:custom" }, {})
local cmd_custom_focus = calls[#calls].params.layout.block.options.command
assert(cmd_custom_focus[2] == "mirror")
assert(cmd_custom_focus[5] == "--block" and cmd_custom_focus[6] == "block:custom")
assert(cmd_custom_focus[7] == "--agent" and cmd_custom_focus[8] == "my-tui",
  "expected custom options.agents focus-detect mirror command")

pick_requests = {}
next_pick = nil
actions.rex_chat.run({ session_id = "s1", block_id = "block:shell" }, {})
local has_custom_pick = false
for _, item in ipairs(pick_requests[1].items) do
  if item.id == "new:myagent" then
    assert(item.title == "+ New MyAgent ACP Chat")
    has_custom_pick = true
  end
end
assert(has_custom_pick, "expected + New MyAgent ACP Chat in picker")

-- 5f: "+ New" for a custom or configured agent must not reuse a directory that
-- holds a saved journal: `rat-chat new` would resume that conversation with
-- its old agent instead of starting the one that was picked.
local function flag_value(command, flag)
  for i, part in ipairs(command) do
    if part == flag then return command[i + 1] end
  end
  return nil
end
local sessions_root = scratch .. "/xdg_data/rat-chat/sessions"
local saved_dir = sessions_root .. "/block_shell"
os.execute("mkdir -p '" .. saved_dir .. "' && : > '" .. saved_dir .. "/journal'")
rat_pane({
  agent = { "configured-acp" },
  agents = {
    { key = "myagent", name = "MyAgent", command = { "my-acp-bin", "--serve" }, process = "my-tui" },
  },
})
for _, pick in ipairs({ "new:myagent", "new:configured", "new:opencode" }) do
  next_pick = pick
  actions.rex_chat.run({ session_id = "s1", block_id = "block:shell" }, {})
  local cmd_new = calls[#calls].params.layout.block.options.command
  assert(cmd_new[2] == "new", pick .. ": expected new, got " .. tostring(cmd_new[2]))
  assert(cmd_new[3] ~= saved_dir, pick .. ": reused a state dir that holds a saved journal")
  assert(cmd_new[3]:match("^" .. saved_dir:gsub("%p", "%%%0") .. "%-%d+$"),
    pick .. ": expected a timestamped state dir, got " .. tostring(cmd_new[3]))
end
os.execute("rm -rf '" .. saved_dir .. "'")

-- 5g: reopening a later chat from the same block keeps the block's own ID as
-- origin. Its directory is "block_<uuid>-<unix time>"; folding the time into
-- the ID makes the owner refuse the saved binding.
local uuid = "01a2aa55-6d0f-79a0-8c8b-236aef894326"
local reopen_cases = {
  ["block_" .. uuid] = "block:" .. uuid,
  ["block_" .. uuid .. "-1766600000"] = "block:" .. uuid,
}
for name in pairs(reopen_cases) do
  os.execute("mkdir -p '" .. sessions_root .. "/" .. name .. "' && : > '" .. sessions_root .. "/" .. name .. "/journal'")
end
for name in pairs(reopen_cases) do
  extra_saved_sessions = extra_saved_sessions .. name .. "\n"
end
for name, expected_origin in pairs(reopen_cases) do
  next_pick = "reopen:" .. sessions_root .. "/" .. name
  actions.rex_chat.run({ session_id = "s1", block_id = "block:shell" }, {})
  local cmd_reopen = calls[#calls].params.layout.block.options.command
  assert(cmd_reopen[2] == "open" and cmd_reopen[3] == sessions_root .. "/" .. name,
    name .. ": expected open of the saved dir, got " .. tostring(cmd_reopen[2]) .. " " .. tostring(cmd_reopen[3]))
  assert(flag_value(cmd_reopen, "--origin-block") == expected_origin,
    name .. ": expected origin " .. expected_origin .. ", got " .. tostring(flag_value(cmd_reopen, "--origin-block")))
end
next_pick = nil
extra_saved_sessions = ""
LUA
echo "PASS: rex_chat focus detection, sock attach, picker, placement, and --theme"

# 5. Test rex-chat binary discovery preference over rat-chat
cp "$scratch/path_bin/rat-chat" "$scratch/path_bin/rex-chat"
cp "$scratch/path_bin/rat-chat" "$scratch/path_bin/rat-rex-owner"
cp "$scratch/path_bin/rat-chat" "$scratch/path_bin/opencode"
env -i \
  HOME="$scratch/home" \
  PATH="$scratch/path_bin:/usr/bin:/bin" \
  TMPDIR="$TMPDIR" \
  "$lua_bin" - "$repo_root" "$scratch" <<'LUA'
local repo_root, scratch = arg[1], arg[2]
local actions, calls = {}, {}
rex = {
  action = function(spec) actions[spec.name] = spec end,
  call = function(method, params)
    calls[#calls + 1] = { method = method, params = params }
    return { ok = true }, nil
  end,
}
local rat_pane = dofile(repo_root .. "/rex/rat_pane.lua")
rat_pane({})
actions.rex_chat.run({ session_id = "s1", block_id = "b1" }, { state = "/tmp_state/rex-bin" })
assert(calls[#calls].params.layout.block.options.command[1] == scratch .. "/path_bin/rex-chat",
  "expected rex-chat to be preferred over rat-chat")
LUA
echo "PASS: rex-chat binary discovery"

# 6. Test missing rat-rex-owner fails loudly on rex_chat_new
rm -f "$scratch/path_bin/rat-rex-owner"
env -i \
  HOME="$scratch/home" \
  PATH="$scratch/path_bin:/usr/bin:/bin" \
  TMPDIR="$TMPDIR" \
  "$lua_bin" - "$repo_root" <<'LUA'
local repo_root = arg[1]
local actions = {}
rex = {
  action = function(spec) actions[spec.name] = spec end,
  call = function() return { ok = true }, nil end,
}
local rat_pane = dofile(repo_root .. "/rex/rat_pane.lua")
rat_pane({})
local ok, err = pcall(actions.rex_chat_new.run, { session_id = "s1", block_id = "b1" }, { state = "/tmp_state/no-owner" })
assert(not ok and tostring(err):find("rat-rex-owner binary not found", 1, true), "expected missing rat-rex-owner error, got: " .. tostring(err))
LUA
echo "PASS: missing rat-rex-owner fails loudly"

# 7. Test cross-session agent pane discovery and mirror session targeting
cp "$scratch/path_bin/rat-chat" "$scratch/path_bin/rat-rex-owner"
env -i \
  HOME="$scratch/home" \
  PATH="$scratch/path_bin:/usr/bin:/bin" \
  TMPDIR="$TMPDIR" \
  "$lua_bin" - "$repo_root" "$scratch" <<'LUA'
local repo_root, scratch = arg[1], arg[2]
local actions, calls, pick_requests = {}, {}, {}
local next_pick = nil
rex = {
  action = function(spec) actions[spec.name] = spec end,
  ui = {
    pick = function(req)
      pick_requests[#pick_requests + 1] = req
      return next_pick
    end,
  },
  call = function(method, params)
    calls[#calls + 1] = { method = method, params = params }
    if method == "session.list" then
      return {
        sessions = {
          { session_id = "sess-2", label = "Other" },
          { session_id = "sess-1", label = "Current" },
        },
      }, nil
    end
    if method == "session.view" then
      if params.session_id == "sess-1" then
        return {
          windows = {
            {
              window_id = "win-1",
              label = "Local Tab",
              layers = { { layout = { block = { id = "block:local-claude" } } } },
            },
          },
        }, nil
      elseif params.session_id == "sess-2" then
        return {
          windows = {
            {
              window_id = "win-2",
              label = "Remote Tab",
              layers = { { layout = { block = { id = "block:other-codex" } } } },
            },
          },
        }, nil
      end
    end
    if method == "block.method" and params.method == "process" then
      if params.session_id == "sess-1" and params.block_id == "block:local-claude" then
        return { foreground = { name = "claude" }, cwd = "/Users/test/current" }, nil
      elseif params.session_id == "sess-2" and params.block_id == "block:other-codex" then
        return { foreground = { name = "codex" }, cwd = "/Users/test/other" }, nil
      end
      return { foreground = { name = "zsh" }, cwd = "/Users/test/shell" }, nil
    end
    return { ok = true }, nil
  end,
}
local rat_pane = dofile(repo_root .. "/rex/rat_pane.lua")
rat_pane({})

-- Verify ordering (current session first) and title formatting
actions.rex_chat.run({ session_id = "sess-1", block_id = "block:shell" }, { pick = true })
assert(#pick_requests == 1, "expected picker request")
local pane_items = {}
for _, item in ipairs(pick_requests[1].items) do
  if item.id:sub(1, 5) == "pane:" then
    pane_items[#pane_items + 1] = item
  end
end
assert(#pane_items == 2, "expected 2 panes across sess-1 and sess-2, got " .. tostring(#pane_items))
assert(pane_items[1].id == "pane:sess-1:block:local-claude", "expected current session pane first, got " .. tostring(pane_items[1].id))
assert(pane_items[1].title == "Pane: claude — Local Tab", "unexpected current session title: " .. tostring(pane_items[1].title))
assert(pane_items[2].id == "pane:sess-2:block:other-codex", "expected other session pane second, got " .. tostring(pane_items[2].id))
assert(pane_items[2].title == "Pane: codex — Other · Remote Tab", "unexpected other session title: " .. tostring(pane_items[2].title))

-- Picking the pane from sess-2 mirrors --session sess-2 --block block:other-codex, opened in sess-1
next_pick = { id = "pane:sess-2:block:other-codex" }
actions.rex_chat.run({ session_id = "sess-1", block_id = "block:shell" }, { pick = true })
local launch_call = calls[#calls]
assert(launch_call.method == "session.new_layer", "expected panel opened in current session")
assert(launch_call.params.session_id == "sess-1", "expected panel session_id to be ctx.session_id (sess-1)")
local cmd = launch_call.params.layout.block.options.command
assert(cmd[2] == "mirror", "expected mirror subcommand")
assert(cmd[3] == "--session" and cmd[4] == "sess-2", "expected --session sess-2, got " .. tostring(cmd[4]))
assert(cmd[5] == "--block" and cmd[6] == "block:other-codex", "expected --block block:other-codex, got " .. tostring(cmd[6]))
assert(cmd[7] == "--agent" and cmd[8] == "codex", "expected --agent codex")
assert(cmd[9] == "--cwd" and cmd[10] == "/Users/test/other", "expected --cwd /Users/test/other")
LUA
echo "PASS: cross-session pane discovery and mirror session targeting"

# 8. Test callable-table rex.exec, window_id resolution, and compact/iOS full-screen bounds
mkdir -p "$scratch/xdg_data/rat-chat/sessions/saved_sess" "$scratch/xdg_data/rat-chat/sessions/empty_stale_dir" "$scratch/path_bin/agy"
: > "$scratch/xdg_data/rat-chat/sessions/saved_sess/journal"
env -i \
  HOME="$scratch/chat_home" \
  XDG_DATA_HOME="$scratch/xdg_data" \
  PATH="$scratch/path_bin:/usr/bin:/bin" \
  TMPDIR="$TMPDIR" \
  "$lua_bin" - "$repo_root" "$scratch" <<'LUA'
local repo_root, scratch = arg[1], arg[2]
local actions, calls, pick_requests = {}, {}, {}
local viewport_cols = 48
local client_platform = "ios"

rex = {
  action = function(spec) actions[spec.name] = spec end,
  ui = {
    pick = function(req)
      pick_requests[#pick_requests + 1] = req
      return { id = "pane:sess-1:block:agy-login" }
    end,
  },
  exec = setmetatable({}, {
    __call = function(_, argv)
      if argv[1] == "ls" then
        return { stdout = "saved_sess\nempty_stale_dir\n", status = 0 }, nil
      end
      if argv[1] == "ps" then
        return { stdout = "  100 1 login\n  200 100 agy\n", status = 0 }, nil
      end
      return { stdout = "", status = 0 }, nil
    end,
  }),
  call = function(method, params)
    calls[#calls + 1] = { method = method, params = params }
    if method == "session.list" then
      return { sessions = { { session_id = "sess-1", label = "Mobile" } } }, nil
    end
    if method == "session.view" then
      return {
        windows = {
          {
            window_id = "win:mobile-1",
            label = "Phone Tab",
            layout = { block = { id = "block:agy-login" } },
          },
        },
      }, nil
    end
    if method == "block.method" then
      if params.method == "size" then
        return { columns = viewport_cols, owner = "client:ios-1" }, nil
      end
      return { foreground = { pid = 100, name = "login" }, cwd = "/Users/test/mobile" }, nil
    end
    if method == "client.list" then
      return {
        clients = {
          { client_id = "client:ios-1", info = { platform = client_platform } },
        },
      }, nil
    end
    return { ok = true }, nil
  end,
}
local rat_pane = dofile(repo_root .. "/rex/rat_pane.lua")
rat_pane({})

actions.rex_chat.run({ session_id = "sess-1", block_id = "block:agy-login" }, { pick = true })
assert(#pick_requests == 1, "expected picker request")
local found_saved, found_empty_stale, found_agy, found_new_agy = false, false, false, false
for _, item in ipairs(pick_requests[1].items) do
  if item.id:match("saved_sess$") then found_saved = true end
  if item.id:match("empty_stale_dir$") then found_empty_stale = true end
  if item.id == "pane:sess-1:block:agy-login" then found_agy = true end
  if item.id == "new:agy" then found_new_agy = true end
end
assert(found_saved, "expected discover_sessions to work when rex.exec is a callable table")
assert(not found_empty_stale, "expected discover_sessions to skip directories without sock or journal")
assert(found_agy, "expected snapshot_process_table to work when rex.exec is a callable table")
assert(found_new_agy, "expected find_binary to skip directory path_bin/agy and fall back to mise shim")

local layer_call = calls[#calls]
assert(layer_call.method == "session.new_layer", "expected session.new_layer")
assert(layer_call.params.window_id == "win:mobile-1", "expected resolved window_id win:mobile-1, got " .. tostring(layer_call.params.window_id))
local b = layer_call.params.bounds
assert(b[1] == 0 and b[2] == 0 and b[3] == 1 and b[4] == 1, "expected full-screen [0,0,1,1] bounds on compact/iOS viewport")
LUA
echo "PASS: callable rex.exec, window_id resolution, and compact/iOS bounds"

# Test 8: fresh_state_dir avoids same-second collisions and args.state with journal uses open
rm -rf "$scratch/path_bin/agy" "$scratch/home/.local/share/rat-chat/sessions"
now_sec="$(date +%s)"
mkdir -p "$scratch/home/.local/share/rat-chat/sessions/block_reopen-1"
touch "$scratch/home/.local/share/rat-chat/sessions/block_reopen-1/journal"
mkdir -p "$scratch/home/.local/share/rat-chat/sessions/block_reopen-1-$now_sec"
touch "$scratch/home/.local/share/rat-chat/sessions/block_reopen-1-$now_sec/journal"

HOME="$scratch/home" XDG_DATA_HOME="$scratch/home/.local/share" REPO_ROOT="$repo_root" TEST_TMP="$scratch" PATH="$scratch/path_bin:$PATH" "$lua_bin" - <<'LUA'
local repo = assert(os.getenv("REPO_ROOT"))
local tmp = assert(os.getenv("TEST_TMP"))
local fake_bin = tmp .. "/path_bin"
local xdg_data = assert(os.getenv("XDG_DATA_HOME"))
local saved_state = xdg_data .. "/rat-chat/sessions/block_reopen-1"

local actions = {}
local pick_requests = {}
local calls = {}

_G.rex = {
  action = function(def) actions[def.name] = def end,
  call = function(method, params)
    calls[#calls + 1] = { method = method, params = params }
    if method == "session.new_layer" or method == "session.new_split" then
      return { ok = true }, nil
    elseif method == "session.view" then
      return { windows = {} }, nil
    elseif method == "session.list" then
      return { sessions = {} }, nil
    end
    return {}, nil
  end,
  ui = {
    pick = function(req)
      pick_requests[#pick_requests + 1] = req
      return nil
    end,
  },
}

local register = dofile(repo .. "/rex/rat_pane.lua")
register({ bin = fake_bin .. "/rat-chat", owner = fake_bin .. "/rat-rex-owner" })

-- Explicit args.state with saved journal (and no sock) must use "open", not "new"
actions.rex_chat.run({ session_id = "sess-1", block_id = "block:reopen-1" }, { state = saved_state })
local open_call = calls[#calls]
assert(open_call.method == "session.new_layer", "expected session.new_layer for saved state")
local cmd = open_call.params.layout.block.options.command
assert(cmd[2] == "open" and cmd[3] == saved_state, "expected rat-chat open on saved state, got " .. tostring(cmd[2]))

-- Picker new:* must skip existing block_reopen-1-<epoch> dir to avoid same-second collision
os.execute("ln -sf " .. fake_bin .. "/rat-chat " .. fake_bin .. "/agy")
local ok, err = pcall(function()
  actions.rex_chat.run({ session_id = "sess-1", block_id = "block:reopen-1" }, { pick = true })
end)
assert(ok, "picker failed: " .. tostring(err))
assert(#pick_requests == 1, "expected 1 pick request")
local chosen_new_state = nil
for _, item in ipairs(pick_requests[1].items) do
  if item.id == "new:agy" then
    chosen_new_state = item.subtitle
    break
  end
end
assert(chosen_new_state ~= nil, "expected new:agy item")
local f = io.open(chosen_new_state .. "/journal", "rb")
assert(f == nil, "fresh_state_dir collided with an existing journal: " .. tostring(chosen_new_state))
LUA
echo "PASS: fresh_state_dir collision avoidance and saved journal reopen"

# Test 9: Lazy `ps` process table, deduplicated `session.view`, and remote `ssh = true` mirror `--server`
HOME="$scratch/home" XDG_DATA_HOME="$scratch/home/.local/share" REPO_ROOT="$repo_root" TEST_TMP="$scratch" PATH="$scratch/path_bin:$PATH" "$lua_bin" - <<'LUA'
local repo = assert(os.getenv("REPO_ROOT"))
local tmp = assert(os.getenv("TEST_TMP"))
local fake_bin = tmp .. "/path_bin"
local xdg_data = assert(os.getenv("XDG_DATA_HOME"))

local actions = {}
local calls = {}
local ps_calls = 0
local view_calls = 0

_G.rex = {
  action = function(def) actions[def.name] = def end,
  exec = function(argv)
    if argv[1] == "ps" then
      ps_calls = ps_calls + 1
      return { stdout = "100 1 login\n200 100 agy\n", status = 0 }, nil
    end
    return { stdout = "", status = 0 }, nil
  end,
  call = function(method, params)
    calls[#calls + 1] = { method = method, params = params }
    if method == "session.view" then
      view_calls = view_calls + 1
      return {
        windows = {
          {
            window_id = "win:remote-1",
            label = "Remote Work",
            layout = { block = { id = "block:remote-oc" } },
          },
        },
      }, nil
    elseif method == "session.list" then
      return { sessions = { { session_id = "sess-r1", label = "Remote" } } }, nil
    elseif method == "block.method" then
      if params.method == "size" then
        return { columns = 120, owner = "client:desk" }, nil
      end
      return { foreground = { pid = 500, name = "opencode" }, cwd = "/srv/repo" }, nil
    end
    return { ok = true }, nil
  end,
  ui = {
    pick = function()
      return { id = "pane:sess-r1:block:remote-oc" }
    end,
  },
}

local register = dofile(repo .. "/rex/rat_pane.lua")
register({ bin = fake_bin .. "/rat-chat", owner = fake_bin .. "/rat-rex-owner", ssh = true })

-- 9a: Direct foreground match (`opencode`) on remote pane skips `ps` and forwards `--server`
actions.rex_chat.run({ session_id = "sess-r1", block_id = "block:remote-oc", server = "hetzner-1" }, {})
assert(ps_calls == 0, "expected 0 ps spawns on direct foreground match, got " .. tostring(ps_calls))
local mirror_cmd = calls[#calls].params.layout.block.options.command
local saw_server = false
for i, part in ipairs(mirror_cmd) do
  if part == "--server" and mirror_cmd[i + 1] == "hetzner-1" then
    saw_server = true
  end
end
assert(saw_server, "expected --server hetzner-1 in remote mirror command")

-- 9b: Picker discovery + window_id resolution reuses cached `session.view` (1 RPC instead of 2)
view_calls = 0
actions.rex_chat.run({ session_id = "sess-r1", block_id = "block:remote-oc", server = "hetzner-1" }, { pick = true })
assert(view_calls == 1, "expected 1 deduplicated session.view RPC, got " .. tostring(view_calls))
assert(ps_calls == 0, "expected 0 ps spawns when all panes matched foreground directly, got " .. tostring(ps_calls))
LUA
echo "PASS: lazy ps snapshot, deduplicated session.view, and remote mirror --server"
