import path from "node:path";
import { VERSION } from "./version";

export const HELP_TEXT = `rat-chat v${VERSION}

Usage:
  rat-chat new <state-dir> [--owner <bin>] [--session-id <id>] [--origin-block <id>] [--transparent] [--theme <name>] [-- <agent> ...]
  rat-chat open <state-dir> [--owner <bin>] [--origin-block <id>] [--transparent] [--theme <name>]
  rat-chat resume <state-dir> [--owner <bin>] [--origin-block <id>] [--transparent] [--theme <name>]
  rat-chat serve <state-dir> [--owner <bin>] [--port <n>] [--theme <name>]
  rat-chat mirror --session <rex-session> --block <rex-block> [--server <host>] [--agent <name>] [--cwd <dir>] [--transparent] [--theme <name>] [--port <n>] [--serve-only]
  rat-chat setup
  rat-chat --help | --version

Commands:
  new     Start or connect to rat-rex-owner for <state-dir> and open PixelGUI
  open    Connect to or resume rat-rex-owner at <state-dir> and open PixelGUI
  resume  Resume a saved rat-rex-owner session at <state-dir> and open PixelGUI
  serve   Start the loopback HTTP/SSE bridge and print { url, token, port } JSON
  mirror  Mirror a live Rex TUI pane (read via rex capture + send via Rex)
  setup   Install @zenbu-labs/pixel Electron runtime into ~/.local/share/rex-pixel

Options:
  --owner <bin>       Path to rat-rex-owner binary (default: RAT_REX_OWNER or "rat-rex-owner")
  --session-id <id>   Attach to an existing ACP session ID (via session/resume or session/load)
  --origin-block <id> Rex block ID to bind the owner journal to (sets RAT_ORIGIN_BLOCK)
  --server, -S <host> Remote Rex server host for "mirror" (passes -S <host> to rex)
  --transparent       Enable transparent PixelGUI WebView window
  --theme <name>   Theme preset name (default: RAT_THEME or "auto")
  --port <n>       Port for "serve" mode (default: 0 / ephemeral)
  -h, --help       Show this help message
  -v, --version    Show version
`;

export interface ParsedArgs {
  command: "new" | "open" | "resume" | "serve" | "mirror" | "setup" | "help" | "version";
  stateDir?: string;
  ownerBin: string;
  sessionId?: string;
  originBlock?: string;
  rexSession?: string;
  rexBlock?: string;
  rexServer?: string;
  agentName?: string;
  cwd?: string;
  serveOnly?: boolean;
  transparent: boolean;
  theme?: string;
  port: number;
  agentArgs: string[];
}

function optionValue(argv: string[], index: number, message: string): string {
  const value = argv[index];
  if (value === undefined || value.trim() === "" || value.startsWith("--")) {
    throw new Error(message);
  }
  return value;
}

export function parseCliArgs(argv: string[]): ParsedArgs {
  // Split at "--" first: everything after it belongs to the agent command, so
  // an agent's own -h/-v/--help/--version must not be read as rat-chat's.
  const dashDash = argv.indexOf("--");
  const mainArgs = dashDash >= 0 ? argv.slice(0, dashDash) : argv;
  const agentArgs = dashDash >= 0 ? argv.slice(dashDash + 1) : [];

  if (mainArgs.length === 0 || mainArgs.includes("--help") || mainArgs.includes("-h")) {
    return { command: "help", ownerBin: "rat-rex-owner", transparent: false, port: 0, agentArgs: [] };
  }
  if (mainArgs.includes("--version") || mainArgs.includes("-v")) {
    return { command: "version", ownerBin: "rat-rex-owner", transparent: false, port: 0, agentArgs: [] };
  }

  const cmd = mainArgs[0];
  if (cmd === "setup") {
    if (mainArgs.length > 1) {
      throw new Error(`Unexpected argument for setup: ${mainArgs[1]}`);
    }
    return { command: "setup", ownerBin: "rat-rex-owner", transparent: false, port: 0, agentArgs: [] };
  }
  if (cmd !== "new" && cmd !== "open" && cmd !== "resume" && cmd !== "serve" && cmd !== "mirror") {
    throw new Error(`Unknown command "${cmd}". Run "rat-chat --help" for usage.`);
  }

  let stateDir: string | undefined;
  let ownerBin = process.env.RAT_REX_OWNER ?? "rat-rex-owner";
  let sessionId: string | undefined;
  let originBlock = process.env.RAT_ORIGIN_BLOCK || undefined;
  let rexSession: string | undefined;
  let rexBlock: string | undefined;
  let rexServer: string | undefined;
  let agentName: string | undefined;
  let cwd: string | undefined;
  let serveOnly = false;
  let transparent = false;
  let theme = process.env.RAT_THEME || undefined;
  let port = 0;

  for (let i = 1; i < mainArgs.length; i += 1) {
    const arg = mainArgs[i];
    if (arg === "--owner") {
      ownerBin = optionValue(mainArgs, ++i, "--owner requires a binary path.");
    } else if (arg === "--session-id") {
      sessionId = optionValue(mainArgs, ++i, "--session-id requires a session ID.");
    } else if (arg === "--origin-block") {
      originBlock = optionValue(mainArgs, ++i, "--origin-block requires a block ID.");
    } else if (arg === "--session") {
      rexSession = optionValue(mainArgs, ++i, "--session requires a Rex session ID.");
    } else if (arg === "--block") {
      rexBlock = optionValue(mainArgs, ++i, "--block requires a Rex block ID.");
    } else if (arg === "--server" || arg === "-S") {
      rexServer = optionValue(mainArgs, ++i, `${arg} requires a Rex server host.`);
    } else if (arg === "--agent") {
      agentName = optionValue(mainArgs, ++i, "--agent requires an agent name.");
    } else if (arg === "--cwd") {
      cwd = optionValue(mainArgs, ++i, "--cwd requires a directory path.");
    } else if (arg === "--serve-only") {
      serveOnly = true;
    } else if (arg === "--transparent") {
      transparent = true;
    } else if (arg === "--theme") {
      theme = optionValue(mainArgs, ++i, "--theme requires a theme name.");
    } else if (arg === "--port") {
      const rawPort = optionValue(mainArgs, ++i, "--port requires a port number.");
      const parsed = /^\d+$/.test(rawPort) ? Number(rawPort) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid port: ${rawPort}`);
      }
      port = parsed;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (cmd === "mirror") {
      throw new Error(`Unexpected argument for mirror: ${arg}`);
    } else if (!stateDir) {
      stateDir = path.resolve(arg);
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  if (cmd === "mirror") {
    if (!rexSession || !rexBlock) {
      throw new Error('Missing "--session <rex-session> --block <rex-block>" for "mirror".');
    }
  } else if (!stateDir) {
    throw new Error(`Missing <state-dir> for "${cmd}".`);
  }

  return {
    command: cmd,
    stateDir,
    ownerBin,
    sessionId,
    originBlock,
    rexSession,
    rexBlock,
    rexServer,
    agentName,
    cwd,
    serveOnly,
    transparent,
    theme,
    port,
    agentArgs,
  };
}
