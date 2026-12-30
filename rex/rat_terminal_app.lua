-- Optional Rex adapter for the native terminal-app presenter.
return function(config)
  assert(type(config) == "table", "Rat terminal-app config must be a table")
  assert(type(config.rat) == "string" and config.rat:sub(1, 1) == "/", "Set the absolute Rat executable path")
  assert(type(config.panel_config) == "string" and config.panel_config:sub(1, 1) == "/", "Set the absolute panel config path")

  local function open(ctx, mode, args)
    if type(ctx) ~= "table" or not ctx.session_id or not ctx.block_id or ctx.server then
      error("Open the Rat panel from a local Rex terminal pane", 0)
    end
    local command = { config.rat, "terminal-app-launch", config.panel_config, mode }
    if mode == "reopen" then
      if type(args) ~= "table"
        or type(args.owner) ~= "string" or args.owner == ""
        or type(args.session) ~= "string" or args.session == ""
        or type(args.block) ~= "string" or args.block == ""
        or type(args.acp) ~= "string" or args.acp == "" then
        error("Set owner, session, block, and acp to reopen a Rat panel", 0)
      end
      command[5] = args.owner
      command[6] = args.session
      command[7] = args.block
      command[8] = args.acp
    end
    local result, err = rex.call("session.new_split", {
      session_id = ctx.session_id, anchor_id = ctx.block_id,
      direction = "horizontal", side = "after", focus = true,
      layout = { block = {
        flavor = "com.superlogical.terminal.shell", label = "Rat ACP Panel",
        options = { command = command },
      } },
    })
    if err then error(err, 0) end
    return result
  end

  rex.action {
    name = "rat_terminal_app_new",
    title = "Rat: New SwiftUI ACP Panel",
    category = "Chat",
    description = "Open a new native SwiftUI Rat ACP panel anchored to the focused Rex terminal pane.",
    keywords = "rat rex chat acp swiftui panel",
    run = function(ctx) return open(ctx, "new") end,
  }
  rex.action {
    name = "rat_terminal_app_reopen",
    title = "Rat: Reopen SwiftUI ACP Panel",
    category = "Chat",
    description = "Reopen an existing native SwiftUI Rat ACP panel session.",
    keywords = "rat rex chat acp swiftui panel reopen",
    args = { owner = "string", session = "string", block = "string", acp = "string" },
    run = function(ctx, args) return open(ctx, "reopen", args) end,
  }
end
