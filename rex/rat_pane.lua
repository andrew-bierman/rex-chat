-- Rex Chat actions for the PixelGUI renderer.
local function is_callable(v)
  if type(v) == "function" then return true end
  if type(v) == "table" then
    local mt = getmetatable(v)
    return type(mt) == "table" and type(mt.__call) == "function"
  end
  return false
end

local function expand_home(path)
  if type(path) ~= "string" then return path end
  local home = os.getenv("HOME")
  if home and home ~= "" and path:sub(1, 2) == "~/" then
    return home .. path:sub(2)
  end
  return path
end

local function file_exists(path)
  local f, err = io.open(path, "rb")
  if not f then
    if type(err) == "string" and (err:find("socket", 1, true) or err:find("No such device or address", 1, true)) then
      return true
    end
    return false
  end
  local _, read_err = f:read(1)
  f:close()
  return read_err == nil
end

local function find_binary(name_or_path)
  if type(name_or_path) ~= "string" or name_or_path == "" then
    return nil
  end
  local expanded = expand_home(name_or_path)
  if expanded:find("/", 1, true) then
    return file_exists(expanded) and expanded or nil
  end

  local path_env = os.getenv("PATH") or ""
  for dir in path_env:gmatch("[^:]+") do
    local candidate = dir:gsub("/+$", "") .. "/" .. expanded
    if file_exists(candidate) then
      return candidate
    end
  end

  local fallbacks = {}
  local amber_prefix = os.getenv("AMBER_PREFIX")
  if type(amber_prefix) == "string" and amber_prefix ~= "" then
    fallbacks[#fallbacks + 1] = amber_prefix:gsub("/+$", "") .. "/bin/" .. expanded
  end
  local xdg_data_home = os.getenv("XDG_DATA_HOME")
  if type(xdg_data_home) == "string" and xdg_data_home ~= "" then
    fallbacks[#fallbacks + 1] = xdg_data_home:gsub("/+$", "") .. "/rex/plugins/.amber/bin/" .. expanded
  end
  local home = os.getenv("HOME")
  if type(home) == "string" and home ~= "" then
    local home_clean = home:gsub("/+$", "")
    fallbacks[#fallbacks + 1] = home_clean .. "/.local/share/rex/plugins/.amber/bin/" .. expanded
    fallbacks[#fallbacks + 1] = home_clean .. "/.local/bin/" .. expanded
    fallbacks[#fallbacks + 1] = home_clean .. "/.bun/bin/" .. expanded
    fallbacks[#fallbacks + 1] = home_clean .. "/.opencode/bin/" .. expanded
    fallbacks[#fallbacks + 1] = home_clean .. "/.local/share/mise/shims/" .. expanded
  end
  fallbacks[#fallbacks + 1] = "/opt/homebrew/bin/" .. expanded
  fallbacks[#fallbacks + 1] = "/usr/local/bin/" .. expanded
  for _, candidate in ipairs(fallbacks) do
    if file_exists(candidate) then
      return candidate
    end
  end
  return nil
end

local function basename(path)
  if type(path) ~= "string" or path == "" then return nil end
  return path:match("([^/]+)$")
end

local function sessions_root_dir()
  local xdg = os.getenv("XDG_DATA_HOME")
  if type(xdg) == "string" and xdg ~= "" then
    return xdg:gsub("/+$", "") .. "/rat-chat/sessions"
  end
  local home = os.getenv("HOME") or ""
  return home:gsub("/+$", "") .. "/.local/share/rat-chat/sessions"
end

local function sanitize_block_id(block_id)
  return tostring(block_id):gsub("[^%w%-_]", "_")
end

local function session_state_dir(block_id)
  return sessions_root_dir() .. "/" .. sanitize_block_id(block_id)
end

-- State directory for a new chat started from block_id. `rat-chat new` on a
-- directory that already holds a journal resumes that conversation with its
-- recorded agent and ignores the agent it was given, so a new chat needs a
-- directory with neither a live socket nor a saved journal.
local function fresh_state_dir(block_id)
  local dir = session_state_dir(block_id)
  if file_exists(dir .. "/sock") or file_exists(dir .. "/journal") then
    local stamp = os.time()
    local offset = 0
    repeat
      dir = session_state_dir(block_id .. "-" .. tostring(stamp + offset))
      offset = offset + 1
    until not (file_exists(dir .. "/sock") or file_exists(dir .. "/journal"))
  end
  return dir
end

local UUID_PATTERN = "%x%x%x%x%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-" .. string.rep("%x", 12)

-- Recovers the origin block from a state directory name. Directories are
-- named "block_<uuid>", or "block_<uuid>-<unix time>" for later chats from
-- the same block (see fresh_state_dir). The time suffix is digits and a dash,
-- which a loose hex-and-dash match would fold into the block ID; the owner
-- then refuses to reopen because the origin differs from the saved binding.
local function origin_block_from_state_id(id)
  local uuid = id:match("^block_(" .. UUID_PATTERN .. ")$")
    or id:match("^block_(" .. UUID_PATTERN .. ")%-%d+$")
    or id:match("^block_([%x%-]+)")
  return uuid and ("block:" .. uuid) or nil
end

local BUILTIN_AGENTS = {
  { key = "agy", title = "+ New Antigravity (agy) ACP Chat", bin = "agy", args = { "acp" }, processes = { "agy" } },
  { key = "claude", title = "+ New Claude ACP Chat", bin = "claude-agent-acp", args = {}, processes = { "claude" } },
  { key = "codex", title = "+ New Codex ACP Chat", bin = "codex-acp", args = {}, processes = { "codex" } },
  { key = "pi", title = "+ New Pi ACP Chat", bin = "pi-acp", args = {}, processes = { "pi" } },
  { key = "opencode", title = "+ New OpenCode ACP Chat", bin = "opencode", args = { "acp" }, processes = { "opencode" } },
  { key = "copilot", title = "+ New Copilot ACP Chat", bin = "copilot", args = { "--acp" }, processes = { "copilot" } },
  { key = "kiro", title = "+ New Kiro ACP Chat", bin = "kiro-cli", args = { "acp" }, processes = { "kiro", "kiro-cli" } },
  { key = "vibe", title = "+ New Mistral Vibe ACP Chat", bin = "vibe-acp", args = {}, processes = { "vibe", "mistral-vibe" } },
  { key = "cursor", title = "+ New Cursor ACP Chat", bin = "cursor-agent", args = { "acp" }, processes = { "cursor-agent" } },
  { key = "qwen", title = "+ New Qwen ACP Chat", bin = "qwen", args = { "--acp" }, processes = { "qwen" } },
  { key = "gemini", title = "+ New Gemini ACP Chat", bin = "gemini", args = { "--acp" }, processes = { "gemini" }, show_in_new = false },
}

local BUILTIN_BY_KEY = {}
for _, spec in ipairs(BUILTIN_AGENTS) do
  BUILTIN_BY_KEY[spec.key] = spec
end

local function copy_command_with_resolved_bin(cmd)
  if type(cmd) ~= "table" or #cmd == 0 then return nil end
  local resolved = find_binary(cmd[1])
  if not resolved then
    return nil
  end
  local out = { resolved }
  for i = 2, #cmd do
    out[#out + 1] = cmd[i]
  end
  return out
end

return function(options)
  options = options or {}
  assert(type(options) == "table", "Rat pane options must be a table")

  local renderer = options.renderer or "auto"
  assert(renderer == "pixel" or renderer == "auto",
    "Set renderer to pixel or auto")
  local placement = options.placement or "auto"
  assert(placement == "auto" or placement == "panel" or placement == "split",
    "Set placement to auto, panel, or split")
  local panel_bounds = options.panel_bounds or { 0.1, 0.06, 0.8, 0.88 }
  assert(type(panel_bounds) == "table" and #panel_bounds == 4,
    "panel_bounds must be a 4-element table")
  assert(options.transparent == nil or type(options.transparent) == "boolean",
    "transparent must be a boolean")
  assert(options.ssh == nil or type(options.ssh) == "boolean",
    "ssh must be a boolean")
  if options.bin ~= nil then
    assert(type(options.bin) == "string" and options.bin ~= "",
      "Set options.bin to a non-empty rex-chat/rat-chat path or binary name")
  end
  if options.theme ~= nil then
    assert(type(options.theme) == "string" and options.theme ~= "",
      "Set options.theme to a non-empty theme name")
  end
  assert(options.agent == nil or type(options.agent) == "table",
    "options.agent must be a command list, for example { \"/path/to/agent\", \"acp\" }")
  assert(options.owner == nil or (type(options.owner) == "string" and options.owner ~= ""),
    "options.owner must be a non-empty string")
  assert(options.agents == nil or type(options.agents) == "table",
    "options.agents must be a list of custom agent specs")

  local function resolve_bin()
    local bin = options.bin and find_binary(options.bin)
      or (not options.bin and (find_binary("rex-chat") or find_binary("rat-chat")))
    if bin then
      return bin
    end
    error("rex-chat/rat-chat binary not found; run scripts/install-local.sh, install rex-chat on PATH or .amber/bin, or set options.bin", 0)
  end

  local custom_agents = {}
  local process_lookup = {}
  for _, spec in ipairs(BUILTIN_AGENTS) do
    for _, proc in ipairs(spec.processes or {}) do
      process_lookup[proc] = { key = spec.key, spec = spec }
    end
  end
  if type(options.agents) == "table" then
    for i, spec in ipairs(options.agents) do
      assert(type(spec) == "table", "Each entry in options.agents must be a table")
      local cmd = nil
      if type(spec.command) == "table" and #spec.command > 0 then
        cmd = spec.command
      elseif type(spec.bin) == "string" and spec.bin ~= "" then
        cmd = { spec.bin }
        if type(spec.args) == "table" then
          for _, a in ipairs(spec.args) do
            cmd[#cmd + 1] = a
          end
        end
      else
        error("Each entry in options.agents must define command or bin", 0)
      end
      local key = spec.key or spec.id or spec.name or ("custom-" .. tostring(i))
      local label_name = spec.name or spec.key or basename(cmd[1]) or "Custom"
      local title = spec.title or ("+ New " .. tostring(label_name) .. " ACP Chat")
      local entry = {
        key = tostring(key),
        title = title,
        command = cmd,
      }
      custom_agents[#custom_agents + 1] = entry
      local procs = spec.processes or spec.process
      if type(procs) == "string" and procs ~= "" then
        process_lookup[procs] = { key = entry.key, custom = entry }
      elseif type(procs) == "table" then
        for _, p in ipairs(procs) do
          if type(p) == "string" and p ~= "" then
            process_lookup[p] = { key = entry.key, custom = entry }
          end
        end
      end
    end
  end

  local function resolve_agent_command(agent_name)
    local proc_entry = process_lookup[agent_name]
    if proc_entry and proc_entry.custom then
      return copy_command_with_resolved_bin(proc_entry.custom.command)
    end
    local spec = (proc_entry and proc_entry.spec) or BUILTIN_BY_KEY[agent_name]
    if spec then
      local bin = find_binary(spec.bin)
      if bin then
        local out = { bin }
        for _, a in ipairs(spec.args or {}) do
          out[#out + 1] = a
        end
        return out
      end
      if (spec.key == "claude" or spec.key == "codex" or spec.key == "pi")
        and type(options.agent) == "table" and #options.agent > 0 then
        return options.agent
      end
    end
    return nil
  end

  local function snapshot_process_table()
    if not is_callable(rex.exec) then
      return nil
    end
    local ok, res, err = pcall(rex.exec, { "ps", "-eo", "pid=,ppid=,comm=" }, { timeout = 2 })
    if not ok or err or not res then
      return nil
    end
    local out = type(res) == "table" and res.stdout or (type(res) == "string" and res or "")
    if type(out) ~= "string" or out == "" then
      return nil
    end
    local children = {}
    for line in out:gmatch("[^\r\n]+") do
      local pid_s, ppid_s, comm = line:match("^%s*(%d+)%s+(%d+)%s+(.+)$")
      if pid_s and ppid_s and comm then
        local pid = tonumber(pid_s)
        local ppid = tonumber(ppid_s)
        if pid and ppid then
          local list = children[ppid]
          if not list then
            list = {}
            children[ppid] = list
          end
          list[#list + 1] = { pid = pid, comm = comm:gsub("%s+$", "") }
        end
      end
    end
    return children
  end

  local function find_descendant_agent(root_pid, proc_table)
    if type(root_pid) ~= "number" or type(proc_table) ~= "table" then
      return nil
    end
    local queue = { { pid = root_pid, depth = 0 } }
    local visited = { [root_pid] = true }
    local head = 1
    while head <= #queue do
      local cur = queue[head]
      head = head + 1
      if cur.depth < 6 then
        local kids = proc_table[cur.pid]
        if kids then
          for _, k in ipairs(kids) do
            if not visited[k.pid] then
              visited[k.pid] = true
              local base = basename(k.comm)
              if base and process_lookup[base] then
                return base
              end
              queue[#queue + 1] = { pid = k.pid, depth = cur.depth + 1 }
            end
          end
        end
      end
    end
    return nil
  end

  local function detect_pane_agent(session_id, block_id, proc_table)
    local info = nil
    if type(rex.call) == "function" then
      local ok, res, call_err = pcall(rex.call, "block.method", {
        session_id = session_id,
        block_id = block_id,
        flavor = "com.superlogical.terminal",
        method = "process",
        params = {},
      })
      if ok and not call_err and type(res) == "table" and (res.foreground ~= nil or res.child ~= nil or res.cwd ~= nil or res.home ~= nil) then
        info = res
      end
    end
    if not info and type(rex.block) == "table" and type(rex.block.call) == "function" then
      local ok, res, call_err = pcall(rex.block.call, "com.superlogical.terminal", "process", {
        session_id = session_id,
        block_id = block_id,
      })
      if ok and not call_err and type(res) == "table" then
        info = res
      end
    end
    if type(info) ~= "table" then
      return nil
    end

    local cwd = (type(info.cwd) == "string" and info.cwd ~= "") and info.cwd or nil
    local candidates = {}
    local function push_proc_candidates(proc)
      if type(proc) ~= "table" then return end
      candidates[#candidates + 1] = proc.name
      candidates[#candidates + 1] = proc.argv0
      candidates[#candidates + 1] = proc.script
      candidates[#candidates + 1] = proc.invoked_path
    end
    push_proc_candidates(info.foreground)
    if type(info.ancestors) == "table" then
      for _, anc in ipairs(info.ancestors) do
        push_proc_candidates(anc)
      end
    end
    push_proc_candidates(info.child)

    local recognized_agent = nil
    for _, raw in ipairs(candidates) do
      local base = basename(raw)
      if base and process_lookup[base] then
        recognized_agent = base
        break
      end
    end

    if not recognized_agent and proc_table then
      local root_pid = (type(info.foreground) == "table" and info.foreground.pid)
        or (type(info.child) == "table" and info.child.pid)
        or nil
      if type(root_pid) == "number" then
        recognized_agent = find_descendant_agent(root_pid, proc_table)
      end
    end

    local command = recognized_agent and resolve_agent_command(recognized_agent) or nil
    return {
      block_id = block_id,
      agent = recognized_agent,
      command = command,
      cwd = cwd,
    }
  end

  local function discover_sessions()
    local root = sessions_root_dir()
    local sessions = {}
    if not is_callable(rex.exec) then
      return sessions
    end
    local ok, res, err = pcall(rex.exec, { "ls", "-1", root }, { timeout = 3 })
    if not ok or err or not res then
      return sessions
    end
    local out = type(res) == "table" and res.stdout or (type(res) == "string" and res or "")
    if type(out) ~= "string" then
      return sessions
    end
    for line in out:gmatch("[^\r\n]+") do
      if line ~= "" and line ~= "." and line ~= ".." then
        local dir = root .. "/" .. line
        local has_sock = file_exists(dir .. "/sock")
        if has_sock or file_exists(dir .. "/journal") then
          sessions[#sessions + 1] = {
            id = line,
            state_dir = dir,
            active = has_sock,
          }
        end
      end
    end
    table.sort(sessions, function(a, b)
      if a.active ~= b.active then return a.active end
      return a.id < b.id
    end)
    return sessions
  end

  local function collect_blocks(node, seen, out, win_label)
    if type(node) ~= "table" then return end
    local current_label = (type(node.window_id) == "string" and type(node.label) == "string" and node.label ~= "")
      and node.label
      or win_label
    if type(node.block) == "table" then
      local id = node.block.id or node.block.block_id
      if type(id) == "string" and id ~= "" and not seen[id] then
        seen[id] = true
        out[#out + 1] = { block_id = id, window_label = current_label }
      end
    end
    if type(node.blocks) == "table" then
      for k, blk in pairs(node.blocks) do
        if type(blk) == "table" then
          local id = blk.id or blk.block_id or (type(k) == "string" and k or nil)
          if type(id) == "string" and id ~= "" and not seen[id] then
            seen[id] = true
            out[#out + 1] = { block_id = id, window_label = current_label }
          end
        end
      end
    end
    for _, key in ipairs({ "windows", "layers", "layout", "children", "tabs", "first", "second" }) do
      if type(node[key]) == "table" then
        collect_blocks(node[key], seen, out, current_label)
      end
    end
    for i = 1, #node do
      if type(node[i]) == "table" then
        collect_blocks(node[i], seen, out, current_label)
      end
    end
  end

  local function discover_agent_panes(session_id, proc_table)
    local panes = {}
    local ok, view, err = pcall(rex.call, "session.view", { session_id = session_id })
    if not ok or err or type(view) ~= "table" then
      return panes
    end
    local blocks = {}
    collect_blocks(view, {}, blocks, nil)
    for _, b in ipairs(blocks) do
      local info = detect_pane_agent(session_id, b.block_id, proc_table)
      if info and info.agent then
        info.window_label = b.window_label
        panes[#panes + 1] = info
      end
    end
    return panes
  end

  local function discover_all_agent_panes(current_session_id, proc_table)
    local sessions_to_scan = {}
    local seen_sessions = {}
    local current_label = nil
    local list_sessions = {}

    if type(rex.call) == "function" then
      local ok, res, err = pcall(rex.call, "session.list", {})
      if ok and not err and type(res) == "table" and type(res.sessions) == "table" then
        for _, s in ipairs(res.sessions) do
          if type(s) == "table" and type(s.session_id) == "string" and s.session_id ~= "" then
            local label = (type(s.label) == "string" and s.label ~= "") and s.label or nil
            if s.session_id == current_session_id then
              current_label = label
            end
            list_sessions[#list_sessions + 1] = { session_id = s.session_id, label = label }
          end
        end
      end
    end

    if type(current_session_id) == "string" and current_session_id ~= "" then
      seen_sessions[current_session_id] = true
      sessions_to_scan[#sessions_to_scan + 1] = {
        session_id = current_session_id,
        label = current_label,
      }
    end
    for _, s in ipairs(list_sessions) do
      if not seen_sessions[s.session_id] then
        seen_sessions[s.session_id] = true
        sessions_to_scan[#sessions_to_scan + 1] = s
      end
    end

    local all_panes = {}
    for _, sess in ipairs(sessions_to_scan) do
      for _, info in ipairs(discover_agent_panes(sess.session_id, proc_table)) do
        info.session_id = sess.session_id
        info.session_label = sess.label
        all_panes[#all_panes + 1] = info
      end
    end
    return all_panes
  end

  local function resolve_placement(args, _is_rex_chat)
    local effective = (args and args.placement) or placement
    assert(effective == "auto" or effective == "panel" or effective == "split",
      "Set placement to auto, panel, or split")
    if effective == "split" then return "split" end
    return "panel"
  end

  local function resolve_window_id(session_id, block_id, ctx_window_id)
    if type(ctx_window_id) == "string" and ctx_window_id ~= "" then
      return ctx_window_id
    end
    if type(rex.call) ~= "function" or type(session_id) ~= "string" or type(block_id) ~= "string" then
      return nil
    end
    local ok, view, err = pcall(rex.call, "session.view", { session_id = session_id })
    if not ok or err or type(view) ~= "table" or type(view.windows) ~= "table" then
      return nil
    end
    for _, w in ipairs(view.windows) do
      if type(w) == "table" and type(w.window_id) == "string" and w.window_id ~= "" then
        local win_blocks = {}
        collect_blocks(w, {}, win_blocks, nil)
        for _, b in ipairs(win_blocks) do
          if b.block_id == block_id then
            return w.window_id
          end
        end
      end
    end
    return nil
  end

  local function is_compact_viewport(session_id, block_id, ctx_client_id)
    local owner_client_id = nil
    if type(rex.call) == "function" and type(session_id) == "string" and type(block_id) == "string" then
      local ok, res, err = pcall(rex.call, "block.method", {
        session_id = session_id,
        block_id = block_id,
        flavor = "com.superlogical.terminal",
        method = "size",
        params = {},
      })
      if ok and not err and type(res) == "table" then
        if type(res.columns) == "number" and res.columns > 0 and res.columns < 85 then
          return true
        end
        if type(res.owner) == "string" and res.owner ~= "" then
          owner_client_id = res.owner
        end
      end
    end
    local target_client = (type(ctx_client_id) == "string" and ctx_client_id ~= "") and ctx_client_id or owner_client_id
    if target_client and type(rex.call) == "function" then
      local ok, res, err = pcall(rex.call, "client.list", {})
      if ok and not err and type(res) == "table" and type(res.clients) == "table" then
        for _, c in ipairs(res.clients) do
          if type(c) == "table" and c.client_id == target_client and type(c.info) == "table" and c.info.platform == "ios" then
            return true
          end
        end
      end
    end
    return false
  end

  local function open_panel_or_split(ctx, command, cwd, placement_arg, is_rex_chat)
    local block_options = {
      shell = "none",
      command = command,
      exit = { on_completion = false },
    }
    if type(cwd) == "string" and cwd ~= "" then
      block_options.cwd = cwd
    end
    local block_spec = {
      flavor = "com.superlogical.terminal.shell",
      label = "Rex Chat",
      options = block_options,
    }
    local layout = (type(rex.layout) == "table" and type(rex.layout.block) == "function")
      and rex.layout.block(block_spec)
      or { block = block_spec }

    local target_placement = resolve_placement({ placement = placement_arg }, is_rex_chat)
    local result, err
    if target_placement == "panel" then
      local effective_bounds = (options.panel_bounds == nil and is_compact_viewport(ctx.session_id, ctx.block_id, ctx.client_id))
        and { 0, 0, 1, 1 }
        or panel_bounds
      local layer_req = {
        session_id = ctx.session_id,
        bounds = effective_bounds,
        focus = true,
        layout = layout,
      }
      local win_id = resolve_window_id(ctx.session_id, ctx.block_id, ctx.window_id)
      if win_id then
        layer_req.window_id = win_id
      end
      if type(rex.session) == "table" and type(rex.session.new_layer) == "function" then
        result, err = rex.session.new_layer(layer_req)
      else
        result, err = rex.call("session.new_layer", layer_req)
      end
    else
      local split_req = {
        session_id = ctx.session_id,
        anchor_id = ctx.block_id,
        direction = "horizontal",
        side = "after",
        focus = true,
        layout = layout,
      }
      if type(rex.session) == "table" and type(rex.session.new_split) == "function" then
        result, err = rex.session.new_split(split_req)
      else
        result, err = rex.call("session.new_split", split_req)
      end
    end
    if err then error(err, 0) end
    return result
  end

  local function launch_mirror(ctx, args)
    local bin = resolve_bin()
    local allow_remote = (options.ssh == true)
    if not ctx.session_id or not ctx.block_id or (ctx.server and not allow_remote) then
      error("Choose a local Rex terminal pane", 0)
    end
    local target_session = (args and type(args.session_id) == "string" and args.session_id ~= "")
      and args.session_id
      or ctx.session_id
    local target_block = (args and type(args.block_id) == "string" and args.block_id ~= "")
      and args.block_id
      or ctx.block_id
    local command = { bin, "mirror", "--session", target_session, "--block", target_block }
    if args and type(args.agent_name) == "string" and args.agent_name ~= "" then
      command[#command + 1] = "--agent"
      command[#command + 1] = args.agent_name
    end
    if args and type(args.cwd) == "string" and args.cwd ~= "" then
      command[#command + 1] = "--cwd"
      command[#command + 1] = args.cwd
    end
    if options.transparent == true then
      command[#command + 1] = "--transparent"
    end
    local theme = (args and type(args.theme) == "string" and args.theme ~= "") and args.theme or options.theme
    if theme then
      command[#command + 1] = "--theme"
      command[#command + 1] = theme
    end
    return open_panel_or_split(ctx, command, args and args.cwd, args and args.placement, true)
  end

  local function launch(ctx, args, action, is_rex_chat)
    local bin = resolve_bin()
    local allow_remote = (options.ssh == true)
    if not ctx.session_id or not ctx.block_id or (ctx.server and not allow_remote) then
      error("Choose a local Rex terminal pane", 0)
    end
    if type(args.state) ~= "string" or args.state:sub(1, 1) ~= "/" then
      error("Set state to an absolute path", 0)
    end

    local agent_cmd = (type(args.agent) == "table" and #args.agent > 0) and args.agent or options.agent
    if action == "new" and (type(agent_cmd) ~= "table" or #agent_cmd == 0) and not file_exists(args.state .. "/sock") then
      for _, preset in ipairs(BUILTIN_AGENTS) do
        local resolved = resolve_agent_command(preset.key)
        if resolved and #resolved > 0 then
          agent_cmd = resolved
          break
        end
      end
      if type(agent_cmd) ~= "table" or #agent_cmd == 0 then
        error("No ACP agent found for rex_chat_new; install opencode, claude-agent-acp, codex-acp, or agy, or pass opts.agent", 0)
      end
    end
    local command = { bin, action, args.state }
    if action == "new" or action == "open" then
      local owner_bin = nil
      if type(options.owner) == "string" and options.owner ~= "" then
        local expanded_owner = expand_home(options.owner)
        owner_bin = find_binary(expanded_owner) or expanded_owner
      else
        owner_bin = find_binary("rat-rex-owner")
      end
      if owner_bin then
        command[#command + 1] = "--owner"
        command[#command + 1] = owner_bin
      elseif action == "new" or not file_exists(args.state .. "/sock") then
        error("rat-rex-owner binary not found; run scripts/install-local.sh, install rat-rex-owner on PATH or .amber/bin, or set options.owner", 0)
      end
      local origin_block = (type(args.origin_block) == "string" and args.origin_block ~= "")
        and args.origin_block
        or ctx.block_id
      if type(origin_block) == "string" and origin_block ~= "" then
        command[#command + 1] = "--origin-block"
        command[#command + 1] = origin_block
      end
    end
    if options.transparent == true then
      command[#command + 1] = "--transparent"
    end
    local theme = (args and type(args.theme) == "string" and args.theme ~= "") and args.theme or options.theme
    if theme then
      command[#command + 1] = "--theme"
      command[#command + 1] = theme
    end
    if action == "new" and type(args.session_id) == "string" and args.session_id ~= "" then
      command[#command + 1] = "--session-id"
      command[#command + 1] = args.session_id
    end
    if action == "new" and type(agent_cmd) == "table" and #agent_cmd > 0 then
      command[#command + 1] = "--"
      for _, arg in ipairs(agent_cmd) do
        command[#command + 1] = arg
      end
    end

    return open_panel_or_split(ctx, command, args.cwd, args and args.placement, is_rex_chat)
  end

  local function run_rex_chat(ctx, args)
    args = args or {}
    resolve_bin()
    local allow_remote = (options.ssh == true)
    if not ctx.session_id or not ctx.block_id or (ctx.server and not allow_remote) then
      error("Choose a local Rex terminal pane", 0)
    end

    local proc_table = snapshot_process_table()
    local focused_info = detect_pane_agent(ctx.session_id, ctx.block_id, proc_table)
    local focused_cwd = focused_info and focused_info.cwd or nil

    if type(args.state) == "string" and args.state ~= "" then
      local has_sock = file_exists(args.state .. "/sock")
      local has_journal = file_exists(args.state .. "/journal")
      local action = (has_sock or has_journal) and "open" or "new"
      local agent_cmd = (type(options.agent) == "table" and #options.agent > 0) and options.agent or (focused_info and focused_info.command or nil)
      return launch(ctx, {
        state = args.state,
        placement = args.placement,
        theme = args.theme,
        agent = agent_cmd,
        cwd = focused_cwd,
      }, action, true)
    end

    if args.pick ~= true then
      local state_dir = session_state_dir(ctx.block_id)
      if file_exists(state_dir .. "/sock") then
        return launch(ctx, {
          state = state_dir,
          placement = args.placement,
          theme = args.theme,
          cwd = focused_cwd,
        }, "open", true)
      end
      if focused_info and focused_info.agent then
        return launch_mirror(ctx, {
          block_id = ctx.block_id,
          agent_name = focused_info.agent,
          cwd = focused_cwd,
          placement = args.placement,
          theme = args.theme,
        })
      end
    end

    local items = {}
    local item_actions = {}

    for _, s in ipairs(discover_sessions()) do
      local prefix = s.active and "attach:" or "reopen:"
      local id = prefix .. s.state_dir
      local title = (s.active and "Attach: " or "Reopen: ") .. s.id
      items[#items + 1] = {
        id = id,
        title = title,
        subtitle = s.state_dir,
        detail = s.active and "live" or "saved",
        icon = "terminal",
      }
      item_actions[id] = {
        action = "open",
        state = s.state_dir,
        origin_block = origin_block_from_state_id(s.id),
      }
    end

    for _, p in ipairs(discover_all_agent_panes(ctx.session_id, proc_table)) do
      local id = "pane:" .. p.session_id .. ":" .. p.block_id
      local p_state = session_state_dir(p.block_id)
      local has_live_sock = file_exists(p_state .. "/sock")
      local title
      if p.session_id == ctx.session_id then
        title = "Pane: " .. p.agent .. (p.window_label and (" — " .. p.window_label) or (" (" .. p.block_id .. ")"))
      else
        title = "Pane: " .. p.agent .. " — " .. (p.session_label and (p.session_label .. " · ") or "") .. (p.window_label or p.block_id)
      end
      items[#items + 1] = {
        id = id,
        title = title,
        subtitle = p.cwd or p_state,
        detail = has_live_sock and "live" or "mirror",
        icon = "terminal",
      }
      if has_live_sock then
        item_actions[id] = {
          action = "open",
          state = p_state,
          agent = p.command,
          cwd = p.cwd,
          origin_block = p.block_id,
        }
      else
        item_actions[id] = {
          action = "mirror",
          session_id = p.session_id,
          block_id = p.block_id,
          agent_name = p.agent,
          cwd = p.cwd,
        }
      end
    end

    for _, preset in ipairs(BUILTIN_AGENTS) do
      if preset.show_in_new ~= false then
        local cmd = resolve_agent_command(preset.key)
        if cmd then
          local id = "new:" .. preset.key
          local state_dir = fresh_state_dir(ctx.block_id)
          items[#items + 1] = {
            id = id,
            title = preset.title,
            subtitle = focused_cwd or state_dir,
            icon = "terminal",
          }
          item_actions[id] = {
            action = "new",
            state = state_dir,
            agent = cmd,
            cwd = focused_cwd,
          }
        end
      end
    end

    for _, custom in ipairs(custom_agents) do
      local cmd = copy_command_with_resolved_bin(custom.command)
      if cmd then
        local id = "new:" .. custom.key
        local state_dir = fresh_state_dir(ctx.block_id)
        items[#items + 1] = {
          id = id,
          title = custom.title,
          subtitle = focused_cwd or state_dir,
          icon = "terminal",
        }
        item_actions[id] = {
          action = "new",
          state = state_dir,
          agent = cmd,
          cwd = focused_cwd,
        }
      end
    end

    if type(options.agent) == "table" and #options.agent > 0 then
      local id = "new:configured"
      local state_dir = fresh_state_dir(ctx.block_id)
      items[#items + 1] = {
        id = id,
        title = "+ New Configured ACP Chat (" .. (basename(options.agent[1]) or options.agent[1]) .. ")",
        subtitle = focused_cwd or state_dir,
        icon = "terminal",
      }
      item_actions[id] = {
        action = "new",
        state = state_dir,
        agent = options.agent,
        cwd = focused_cwd,
      }
    end

    if type(rex.ui) ~= "table" or type(rex.ui.pick) ~= "function" then
      error("rex.ui.pick is not available", 0)
    end
    local chosen = rex.ui.pick {
      title = "Rex Chat",
      placeholder = "Search sessions, agent panes, or start new…",
      items = items,
    }
    if chosen == nil then
      return nil
    end

    local chosen_id = type(chosen) == "table" and chosen.id or chosen
    local target = item_actions[chosen_id]
    if not target then
      return nil
    end

    if target.action == "mirror" then
      return launch_mirror(ctx, {
        session_id = target.session_id,
        block_id = target.block_id,
        agent_name = target.agent_name,
        cwd = target.cwd,
        placement = args.placement,
        theme = args.theme,
      })
    end

    return launch(ctx, {
      state = target.state,
      placement = args.placement,
      theme = args.theme,
      agent = target.agent,
      cwd = target.cwd,
      session_id = target.session_id,
      origin_block = target.origin_block,
    }, target.action, true)
  end

  rex.action {
    name = "rex_chat",
    title = "Chat: Open (Focused Pane or Pick)",
    category = "Chat",
    description = "Open Rex Chat for the focused TUI agent pane, or pick an existing session / agent.",
    keywords = "rex chat ai agent acp agy claude codex pi opencode copilot kiro vibe cursor qwen",
    args = { state = "string?", placement = "string?", pick = "boolean?", theme = "string?" },
    run = run_rex_chat,
  }
  rex.action {
    name = "rex_chat_new",
    title = "Chat: New ACP Pane",
    category = "Chat",
    description = "Launch a new Rex Chat ACP session in a split pane.",
    keywords = "rex chat ai agent acp",
    args = { state = "string", theme = "string?" },
    run = function(ctx, args) return launch(ctx, args, "new", false) end,
  }
  rex.action {
    name = "rex_chat_open",
    title = "Chat: Reopen ACP Pane",
    category = "Chat",
    description = "Reopen an existing Rex Chat ACP session in a split pane.",
    keywords = "rex chat ai agent acp",
    args = { state = "string", theme = "string?" },
    run = function(ctx, args) return launch(ctx, args, "open", false) end,
  }
end
