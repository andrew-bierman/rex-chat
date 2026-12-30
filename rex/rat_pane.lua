-- Rex Chat actions for the PixelGUI renderer.
local function load_submodule(name)
  local source = debug and debug.getinfo and debug.getinfo(1, "S").source or ""
  local dir = source:match("^@?(.*)/[^/]*$")
  if dir and dir ~= "" then
    local chunk, err = loadfile(dir .. "/rat_pane/" .. name .. ".lua")
    if chunk then
      return chunk()
    end
    error(err, 0)
  end
  return require("rat_pane." .. name)
end

local paths = load_submodule("paths")
local agents = load_submodule("agents")
local discovery = load_submodule("discovery")(paths, agents)
local placement_mod = load_submodule("placement")(discovery)

return function(options)
  options = options or {}
  assert(type(options) == "table", "Rat pane options must be a table")

  local renderer = options.renderer or "auto"
  assert(renderer == "pixel" or renderer == "auto",
    "Set renderer to pixel or auto")
  local default_placement = options.placement or "auto"
  assert(default_placement == "auto" or default_placement == "panel" or default_placement == "split",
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

  local registry = agents.compile_registry(options, paths.basename)

  local function resolve_bin(find_bin)
    local bin = options.bin and find_bin(options.bin)
      or (not options.bin and (find_bin("rex-chat") or find_bin("rat-chat")))
    if bin then
      return bin
    end
    error("rex-chat/rat-chat binary not found; run PREFIX=$HOME/.local/bin scripts/install-local.sh, install rex-chat on PATH or .amber/bin, or set options.bin", 0)
  end

  local function assert_target_pane(ctx)
    local allow_remote = (options.ssh == true)
    if not ctx.session_id or not ctx.block_id or (ctx.server and not allow_remote) then
      error("Choose a local Rex terminal pane", 0)
    end
  end

  local function launch_mirror(ctx, args, find_bin, view_cache)
    find_bin = find_bin or paths.new_binary_finder()
    local bin = resolve_bin(find_bin)
    assert_target_pane(ctx)

    local target_session = (args and type(args.session_id) == "string" and args.session_id ~= "")
      and args.session_id
      or ctx.session_id
    local target_block = (args and type(args.block_id) == "string" and args.block_id ~= "")
      and args.block_id
      or ctx.block_id
    local command = { bin, "mirror", "--session", target_session, "--block", target_block }
    local target_server = (args and type(args.server) == "string" and args.server ~= "")
      and args.server
      or ((type(ctx.server) == "string" and ctx.server ~= "") and ctx.server or nil)
    if target_server then
      command[#command + 1] = "--server"
      command[#command + 1] = target_server
    end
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
    return placement_mod.open_panel_or_split(
      ctx, options, panel_bounds, default_placement, command, args and args.cwd, args and args.placement, view_cache
    )
  end

  local function launch(ctx, args, action, find_bin, view_cache)
    find_bin = find_bin or paths.new_binary_finder()
    local bin = resolve_bin(find_bin)
    assert_target_pane(ctx)
    if type(args.state) ~= "string" or args.state:sub(1, 1) ~= "/" then
      error("Set state to an absolute path", 0)
    end

    local has_state_sock = nil
    local function state_has_sock()
      if has_state_sock == nil then
        has_state_sock = paths.file_exists(args.state .. "/sock")
      end
      return has_state_sock
    end

    local agent_cmd = (type(args.agent) == "table" and #args.agent > 0) and args.agent or options.agent
    if action == "new" and (type(agent_cmd) ~= "table" or #agent_cmd == 0) and not state_has_sock() then
      for _, preset in ipairs(agents.BUILTIN_AGENTS) do
        local resolved = agents.resolve_agent_command(registry, options, preset.key, find_bin)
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
        local expanded_owner = paths.expand_home(options.owner)
        owner_bin = find_bin(expanded_owner) or expanded_owner
      else
        owner_bin = find_bin("rat-rex-owner")
      end
      if owner_bin then
        command[#command + 1] = "--owner"
        command[#command + 1] = owner_bin
      elseif action == "new" or not state_has_sock() then
        error("rat-rex-owner binary not found; run PREFIX=$HOME/.local/bin scripts/install-local.sh, install rat-rex-owner on PATH or .amber/bin, or set options.owner", 0)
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

    return placement_mod.open_panel_or_split(
      ctx, options, panel_bounds, default_placement, command, args.cwd, args and args.placement, view_cache
    )
  end

  local function run_rex_chat(ctx, args)
    args = args or {}
    local find_bin = paths.new_binary_finder()
    local view_cache = {}
    resolve_bin(find_bin)
    assert_target_pane(ctx)

    local get_proc_table = discovery.new_lazy_proc_table()

    if type(args.state) == "string" and args.state ~= "" then
      local has_sock = paths.file_exists(args.state .. "/sock")
      local has_journal = not has_sock and paths.file_exists(args.state .. "/journal")
      local action = (has_sock or has_journal) and "open" or "new"
      local has_opt_agent = type(options.agent) == "table" and #options.agent > 0
      -- Skip spawning `ps` when opening an existing state dir or when options.agent is already set.
      local need_agent_fallback = (action == "new" and not has_opt_agent)
      local focused_info = discovery.detect_pane_agent(
        ctx.session_id, ctx.block_id, registry, options, find_bin, need_agent_fallback and get_proc_table or nil
      )
      local focused_cwd = focused_info and focused_info.cwd or nil
      local agent_cmd = has_opt_agent and options.agent or (focused_info and focused_info.command or nil)
      return launch(ctx, {
        state = args.state,
        placement = args.placement,
        theme = args.theme,
        agent = agent_cmd,
        cwd = focused_cwd,
      }, action, find_bin, view_cache)
    end

    local focused_info = nil
    if args.pick ~= true then
      local state_dir = paths.session_state_dir(ctx.block_id)
      if paths.file_exists(state_dir .. "/sock") then
        local cwd_info = discovery.detect_pane_agent(ctx.session_id, ctx.block_id, registry, options, find_bin, nil)
        return launch(ctx, {
          state = state_dir,
          placement = args.placement,
          theme = args.theme,
          cwd = cwd_info and cwd_info.cwd or nil,
        }, "open", find_bin, view_cache)
      end
      focused_info = discovery.detect_pane_agent(ctx.session_id, ctx.block_id, registry, options, find_bin, get_proc_table)
      if focused_info and focused_info.agent then
        return launch_mirror(ctx, {
          block_id = ctx.block_id,
          agent_name = focused_info.agent,
          cwd = focused_info.cwd,
          placement = args.placement,
          theme = args.theme,
        }, find_bin, view_cache)
      end
    else
      focused_info = discovery.detect_pane_agent(ctx.session_id, ctx.block_id, registry, options, find_bin, nil)
    end

    local focused_cwd = focused_info and focused_info.cwd or nil
    local items = {}
    local item_actions = {}

    for _, s in ipairs(discovery.discover_sessions()) do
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
        origin_block = paths.origin_block_from_state_id(s.id),
      }
    end

    for _, p in ipairs(discovery.discover_all_agent_panes(ctx.session_id, registry, options, find_bin, get_proc_table, view_cache)) do
      local id = "pane:" .. p.session_id .. ":" .. p.block_id
      local p_state = paths.session_state_dir(p.block_id)
      local has_live_sock = paths.file_exists(p_state .. "/sock")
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

    local cached_new_state_dir = nil
    local function get_new_state_dir()
      if not cached_new_state_dir then
        cached_new_state_dir = paths.fresh_state_dir(ctx.block_id)
      end
      return cached_new_state_dir
    end

    for _, preset in ipairs(agents.BUILTIN_AGENTS) do
      if preset.show_in_new ~= false then
        local cmd = agents.resolve_agent_command(registry, options, preset.key, find_bin)
        if cmd then
          local id = "new:" .. preset.key
          local state_dir = get_new_state_dir()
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

    for _, custom in ipairs(registry.custom_agents) do
      local cmd = agents.copy_command_with_resolved_bin(custom.command, find_bin)
      if cmd then
        local id = "new:" .. custom.key
        local state_dir = get_new_state_dir()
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
      local state_dir = get_new_state_dir()
      items[#items + 1] = {
        id = id,
        title = "+ New Configured ACP Chat (" .. (paths.basename(options.agent[1]) or options.agent[1]) .. ")",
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
      }, find_bin, view_cache)
    end

    return launch(ctx, {
      state = target.state,
      placement = args.placement,
      theme = args.theme,
      agent = target.agent,
      cwd = target.cwd,
      session_id = target.session_id,
      origin_block = target.origin_block,
    }, target.action, find_bin, view_cache)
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
    run = function(ctx, args) return launch(ctx, args, "new", nil, nil) end,
  }
  rex.action {
    name = "rex_chat_open",
    title = "Chat: Reopen ACP Pane",
    category = "Chat",
    description = "Reopen an existing Rex Chat ACP session in a split pane.",
    keywords = "rex chat ai agent acp",
    args = { state = "string", theme = "string?" },
    run = function(ctx, args) return launch(ctx, args, "open", nil, nil) end,
  }
end
