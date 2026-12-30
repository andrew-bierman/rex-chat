-- Floating panel and split placement helpers for Rex Chat.
return function(discovery)
  local M = {}

  function M.resolve_placement(args, default_placement)
    local effective = (args and args.placement) or default_placement
    assert(effective == "auto" or effective == "panel" or effective == "split",
      "Set placement to auto, panel, or split")
    if effective == "split" then return "split" end
    return "panel"
  end

  function M.resolve_window_id(session_id, block_id, ctx_window_id, view_cache)
    if type(ctx_window_id) == "string" and ctx_window_id ~= "" then
      return ctx_window_id
    end
    if type(session_id) ~= "string" or type(block_id) ~= "string" then
      return nil
    end
    local view = discovery.get_session_view(session_id, view_cache)
    if type(view) ~= "table" or type(view.windows) ~= "table" then
      return nil
    end
    for _, w in ipairs(view.windows) do
      if type(w) == "table" and type(w.window_id) == "string" and w.window_id ~= "" then
        local win_blocks = {}
        discovery.collect_blocks(w, {}, win_blocks, nil)
        for _, b in ipairs(win_blocks) do
          if b.block_id == block_id then
            return w.window_id
          end
        end
      end
    end
    return nil
  end

  function M.is_compact_viewport(session_id, block_id, ctx_client_id)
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

  function M.open_panel_or_split(ctx, options, panel_bounds, default_placement, command, cwd, placement_arg, view_cache)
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

    local target_placement = M.resolve_placement({ placement = placement_arg }, default_placement)
    local result, err
    if target_placement == "panel" then
      local effective_bounds = (options.panel_bounds == nil and M.is_compact_viewport(ctx.session_id, ctx.block_id, ctx.client_id))
        and { 0, 0, 1, 1 }
        or panel_bounds
      local layer_req = {
        session_id = ctx.session_id,
        bounds = effective_bounds,
        focus = true,
        layout = layout,
      }
      local win_id = M.resolve_window_id(ctx.session_id, ctx.block_id, ctx.window_id, view_cache)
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

  return M
end
