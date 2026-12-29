-- Built-in and user-configured ACP/TUI agent registry for Rex Chat.
local M = {}

M.BUILTIN_AGENTS = {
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

M.BUILTIN_BY_KEY = {}
for _, spec in ipairs(M.BUILTIN_AGENTS) do
  M.BUILTIN_BY_KEY[spec.key] = spec
end

function M.copy_command_with_resolved_bin(cmd, find_bin)
  if type(cmd) ~= "table" or #cmd == 0 then return nil end
  local resolved = find_bin(cmd[1])
  if not resolved then
    return nil
  end
  local out = { resolved }
  for i = 2, #cmd do
    out[#out + 1] = cmd[i]
  end
  return out
end

function M.compile_registry(options, basename_fn)
  local custom_agents = {}
  local process_lookup = {}
  for _, spec in ipairs(M.BUILTIN_AGENTS) do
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
      local label_name = spec.name or spec.key or basename_fn(cmd[1]) or "Custom"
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

  return {
    custom_agents = custom_agents,
    process_lookup = process_lookup,
  }
end

function M.resolve_agent_command(registry, options, agent_name, find_bin)
  local proc_entry = registry.process_lookup[agent_name]
  if proc_entry and proc_entry.custom then
    return M.copy_command_with_resolved_bin(proc_entry.custom.command, find_bin)
  end
  local spec = (proc_entry and proc_entry.spec) or M.BUILTIN_BY_KEY[agent_name]
  if spec then
    local bin = find_bin(spec.bin)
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

return M
