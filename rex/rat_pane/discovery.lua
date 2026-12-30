-- Session, pane, and lazy process-tree discovery for Rex Chat.
return function(paths, agents)
  local M = {}

  function M.snapshot_process_table()
    if not paths.is_callable(rex.exec) then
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

  -- Defers `ps` until a pane has a numeric root PID whose foreground/ancestors/child
  -- names did not already match a registered agent, and runs at most once per action.
  function M.new_lazy_proc_table()
    local cached = nil
    return function()
      if cached == nil then
        cached = M.snapshot_process_table() or false
      end
      return cached or nil
    end
  end

  function M.find_descendant_agent(root_pid, proc_table, process_lookup)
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
              local base = paths.basename(k.comm)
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

  function M.detect_pane_agent(session_id, block_id, registry, options, find_bin, get_proc_table)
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
      local base = paths.basename(raw)
      if base and registry.process_lookup[base] then
        recognized_agent = base
        break
      end
    end

    if not recognized_agent and get_proc_table then
      local root_pid = (type(info.foreground) == "table" and info.foreground.pid)
        or (type(info.child) == "table" and info.child.pid)
        or nil
      if type(root_pid) == "number" then
        local proc_table = type(get_proc_table) == "function" and get_proc_table() or get_proc_table
        if proc_table then
          recognized_agent = M.find_descendant_agent(root_pid, proc_table, registry.process_lookup)
        end
      end
    end

    local command = recognized_agent and agents.resolve_agent_command(registry, options, recognized_agent, find_bin) or nil
    return {
      block_id = block_id,
      agent = recognized_agent,
      command = command,
      cwd = cwd,
    }
  end

  function M.discover_sessions()
    local root = paths.sessions_root_dir()
    local sessions = {}
    if not paths.is_callable(rex.exec) then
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
        local has_sock = paths.file_exists(dir .. "/sock")
        if has_sock or paths.file_exists(dir .. "/journal") then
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

  function M.collect_blocks(node, seen, out, win_label)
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
        M.collect_blocks(node[key], seen, out, current_label)
      end
    end
    for i = 1, #node do
      if type(node[i]) == "table" then
        M.collect_blocks(node[i], seen, out, current_label)
      end
    end
  end

  function M.get_session_view(session_id, view_cache)
    if type(rex.call) ~= "function" or type(session_id) ~= "string" or session_id == "" then
      return nil
    end
    if view_cache then
      local cached = view_cache[session_id]
      if cached ~= nil then
        return cached or nil
      end
    end
    local ok, view, err = pcall(rex.call, "session.view", { session_id = session_id })
    local resolved = (ok and not err and type(view) == "table") and view or false
    if view_cache then
      view_cache[session_id] = resolved
    end
    return resolved or nil
  end

  function M.discover_agent_panes(session_id, registry, options, find_bin, get_proc_table, view_cache)
    local panes = {}
    local view = M.get_session_view(session_id, view_cache)
    if not view then
      return panes
    end
    local blocks = {}
    M.collect_blocks(view, {}, blocks, nil)
    for _, b in ipairs(blocks) do
      local info = M.detect_pane_agent(session_id, b.block_id, registry, options, find_bin, get_proc_table)
      if info and info.agent then
        info.window_label = b.window_label
        panes[#panes + 1] = info
      end
    end
    return panes
  end

  function M.discover_all_agent_panes(current_session_id, registry, options, find_bin, get_proc_table, view_cache)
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
      for _, info in ipairs(M.discover_agent_panes(sess.session_id, registry, options, find_bin, get_proc_table, view_cache)) do
        info.session_id = sess.session_id
        info.session_label = sess.label
        all_panes[#all_panes + 1] = info
      end
    end
    return all_panes
  end

  return M
end
