-- Filesystem, binary lookup, and session state path helpers for Rex Chat.
local M = {}

function M.is_callable(v)
  if type(v) == "function" then return true end
  if type(v) == "table" then
    local mt = getmetatable(v)
    return type(mt) == "table" and type(mt.__call) == "function"
  end
  return false
end

function M.expand_home(path)
  if type(path) ~= "string" then return path end
  local home = os.getenv("HOME")
  if home and home ~= "" and path:sub(1, 2) == "~/" then
    return home .. path:sub(2)
  end
  return path
end

function M.file_exists(path)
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

function M.basename(path)
  if type(path) ~= "string" or path == "" then return nil end
  return path:match("([^/]+)$")
end

function M.build_search_dirs()
  local dirs = {}
  local seen = {}
  local function add_dir(raw)
    if type(raw) ~= "string" or raw == "" then return end
    local clean = raw:gsub("/+$", "")
    if clean == "" then clean = "/" end
    if not seen[clean] then
      seen[clean] = true
      dirs[#dirs + 1] = clean
    end
  end

  local path_env = os.getenv("PATH") or ""
  for dir in path_env:gmatch("[^:]+") do
    add_dir(dir)
  end

  local amber_prefix = os.getenv("AMBER_PREFIX")
  if type(amber_prefix) == "string" and amber_prefix ~= "" then
    add_dir(amber_prefix:gsub("/+$", "") .. "/bin")
  end
  local xdg_data_home = os.getenv("XDG_DATA_HOME")
  if type(xdg_data_home) == "string" and xdg_data_home ~= "" then
    add_dir(xdg_data_home:gsub("/+$", "") .. "/rex/plugins/.amber/bin")
  end
  local home = os.getenv("HOME")
  if type(home) == "string" and home ~= "" then
    local home_clean = home:gsub("/+$", "")
    add_dir(home_clean .. "/.local/share/rex/plugins/.amber/bin")
    add_dir(home_clean .. "/.local/bin")
    add_dir(home_clean .. "/.bun/bin")
    add_dir(home_clean .. "/.opencode/bin")
    add_dir(home_clean .. "/.local/share/mise/shims")
  end
  add_dir("/opt/homebrew/bin")
  add_dir("/usr/local/bin")
  return dirs
end

-- Creates a per-invocation binary resolver that memoizes both hits and misses
-- across panes and picker presets within one action run without keeping stale
-- misses across separate user invocations.
function M.new_binary_finder()
  local cache = {}
  local search_dirs = nil

  return function(name_or_path)
    if type(name_or_path) ~= "string" or name_or_path == "" then
      return nil
    end
    local cached = cache[name_or_path]
    if cached ~= nil then
      return cached or nil
    end

    local expanded = M.expand_home(name_or_path)
    if expanded:find("/", 1, true) then
      local hit = M.file_exists(expanded) and expanded or false
      cache[name_or_path] = hit
      return hit or nil
    end

    if not search_dirs then
      search_dirs = M.build_search_dirs()
    end
    for _, dir in ipairs(search_dirs) do
      local candidate = (dir == "/" and "" or dir) .. "/" .. expanded
      if M.file_exists(candidate) then
        cache[name_or_path] = candidate
        return candidate
      end
    end

    cache[name_or_path] = false
    return nil
  end
end

function M.find_binary(name_or_path)
  return M.new_binary_finder()(name_or_path)
end

function M.sessions_root_dir()
  local xdg = os.getenv("XDG_DATA_HOME")
  if type(xdg) == "string" and xdg ~= "" then
    return xdg:gsub("/+$", "") .. "/rat-chat/sessions"
  end
  local home = os.getenv("HOME") or ""
  return home:gsub("/+$", "") .. "/.local/share/rat-chat/sessions"
end

function M.sanitize_block_id(block_id)
  return tostring(block_id):gsub("[^%w%-_]", "_")
end

function M.session_state_dir(block_id)
  return M.sessions_root_dir() .. "/" .. M.sanitize_block_id(block_id)
end

-- State directory for a new chat started from block_id. `rat-chat new` on a
-- directory that already holds a journal resumes that conversation with its
-- recorded agent and ignores the agent it was given, so a new chat needs a
-- directory with neither a live socket nor a saved journal.
function M.fresh_state_dir(block_id)
  local dir = M.session_state_dir(block_id)
  if M.file_exists(dir .. "/sock") or M.file_exists(dir .. "/journal") then
    local stamp = os.time()
    local offset = 0
    repeat
      dir = M.session_state_dir(block_id .. "-" .. tostring(stamp + offset))
      offset = offset + 1
    until not (M.file_exists(dir .. "/sock") or M.file_exists(dir .. "/journal"))
  end
  return dir
end

local UUID_PATTERN = "%x%x%x%x%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-" .. string.rep("%x", 12)

-- Recovers the origin block from a state directory name ("block_<uuid>" or
-- "block_<uuid>-<unix time>" from fresh_state_dir) without folding the
-- timestamp suffix into the block UUID.
function M.origin_block_from_state_id(id)
  local uuid = id:match("^block_(" .. UUID_PATTERN .. ")$")
    or id:match("^block_(" .. UUID_PATTERN .. ")%-%d+$")
    or id:match("^block_([%x%-]+)")
  return uuid and ("block:" .. uuid) or nil
end

return M
