local cached_register_pane = nil

local function load_rat_pane()
  if cached_register_pane then
    return cached_register_pane
  end
  local source = debug and debug.getinfo and debug.getinfo(1, "S").source or ""
  local dir = source:match("^@?(.*)/[^/]*$")
  if dir and dir ~= "" then
    local chunk, err = loadfile(dir .. "/rat_pane.lua")
    if chunk then
      cached_register_pane = chunk()
      return cached_register_pane
    end
    error(err, 0)
  end
  cached_register_pane = require("rat_pane")
  return cached_register_pane
end

local M = {}

function M.setup(opts, _context)
  opts = opts or {}
  local register_pane = load_rat_pane()
  register_pane(opts)
  return M
end

return M
