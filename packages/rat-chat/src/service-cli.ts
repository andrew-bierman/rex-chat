#!/usr/bin/env bun
import { runSearchCommand } from "./search-cli";
import { defaultSessionsDir, startChatService } from "./service";
import {
  formatPairingUri,
  loadOrCreateServiceConfig,
  rotateServiceToken,
} from "./service-auth";
import { VERSION } from "./version";


const HELP_TEXT = `rat-service v${VERSION}

Multi-session HTTP+SSE host service for Rex Chat & Canal AI.

Usage:
  rat-service start [--host <addr>] [--port <n>] [--sessions-dir <dir>] [--owner <bin>] [--presets <file>] [--config <file>] [--public-url <url>] [--demo]
  rat-service token [--rotate] [--config <file>] [--url <public-url>]
  rat-service search <words...> [--limit <n>] [--sessions-dir <dir>] [--json]
  rat-service --help | --version

Commands:
  start   Start the multi-session /v1/* HTTP+SSE server (default 127.0.0.1:7337)
  token   Print or rotate the persistent host Bearer token & pairing URI
  search  Search every saved chat on this host, running or not. Turns must
          contain all words; quote a phrase inside the argument: '"exact words"'

Options:
  --host <addr>         Bind host (default: 127.0.0.1)
  --port <n>            Bind port (default: 7337)
  --sessions-dir <dir>  Rex chat sessions root (default: ~/.local/share/rat-chat/sessions)
  --owner <bin>         Path to rat-rex-owner binary (default: RAT_REX_OWNER or "rat-rex-owner")
  --presets <file>      JSON file of server-configured presets
  --config <file>       Path to service.json token/host_id file
  --public-url <url>    Public HTTPS URL (e.g. Tailscale Serve URL) for canal://connect URI
  --url <public-url>    Alias for --public-url in "token" command
  --demo                Run deterministic synthetic sessions without Rex/ACP
  --limit <n>           Show at most this many chats (default: 10)
  --json                Print search results as JSON
  --rotate              Generate a new host Bearer token
  -h, --help            Show this help message
  -v, --version         Show version
`;

export type ParsedServiceArgs =
  | { command: "help" }
  | { command: "version" }
  | {
      command: "token";
      rotate: boolean;
      configPath?: string;
      publicUrl?: string;
    }
  | {
      command: "search";
      query: string;
      limit: number;
      sessionsDir?: string;
      json: boolean;
    }
  | {
      command: "start";
      host: string;
      port: number;
      sessionsDir?: string;
      ownerBin?: string;
      presetsFile?: string;
      configPath?: string;
      publicUrl?: string;
      demo: boolean;
    };

function optionValue(argv: string[], index: number, message: string): string {
  const value = argv[index];
  // "--config --demo" is a missing path, not a file named "--demo".
  if (value === undefined || value.trim() === "" || value.startsWith("--")) throw new Error(message);
  return value;
}

function publicUrlValue(argv: string[], index: number, option: string): string {
  const value = optionValue(argv, index, `${option} requires a URL.`);
  const protocol = URL.canParse(value) ? new URL(value).protocol : "";
  if (protocol !== "http:" && protocol !== "https:") {
    throw new Error(`${option} must be an http(s) URL: ${value}`);
  }
  return value;
}

export function parseServiceCliArgs(argv: string[]): ParsedServiceArgs {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    return { command: "help" };
  }
  if (argv.includes("--version") || argv.includes("-v")) {
    return { command: "version" };
  }

  const cmd = argv[0];
  if (cmd === "token") {
    let rotate = false;
    let configPath: string | undefined;
    let publicUrl: string | undefined;
    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i];
      if (arg === "--rotate") {
        rotate = true;
      } else if (arg === "--config") {
        configPath = optionValue(argv, ++i, "--config requires a path.");
      } else if (arg === "--url" || arg === "--public-url") {
        publicUrl = publicUrlValue(argv, ++i, arg);
      } else {
        throw new Error(`Unknown option for token: ${arg}`);
      }
    }
    return { command: "token", rotate, configPath, publicUrl };
  }

  if (cmd === "search") {
    const words: string[] = [];
    let limit = 10;
    let sessionsDir: string | undefined;
    let json = false;
    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i];
      if (arg === "--limit") {
        const raw = optionValue(argv, ++i, "--limit requires a number.");
        limit = /^\d{1,4}$/.test(raw) ? Number(raw) : 0;
        if (limit < 1) throw new Error(`Invalid limit: ${raw}`);
      } else if (arg === "--sessions-dir") {
        sessionsDir = optionValue(argv, ++i, "--sessions-dir requires a directory.");
      } else if (arg === "--json") {
        json = true;
      } else if (arg === "--") {
        // Everything after it is searched for, even if it looks like an option.
        words.push(...argv.slice(i + 1));
        break;
      } else if (arg.startsWith("--")) {
        throw new Error(`Unknown option for search: ${arg}`);
      } else {
        words.push(arg);
      }
    }
    if (words.length === 0) throw new Error("search requires something to look for.");
    return { command: "search", query: words.join(" "), limit, sessionsDir, json };
  }

  if (cmd !== "start") {
    throw new Error(`Unknown command "${cmd}". Run "rat-service --help" for usage.`);
  }

  let host = "127.0.0.1";
  let port = 7337;
  let sessionsDir: string | undefined;
  let ownerBin: string | undefined;
  let presetsFile: string | undefined;
  let configPath: string | undefined;
  let publicUrl: string | undefined;
  let demo = false;

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--host") {
      host = optionValue(argv, ++i, "--host requires an address.");
    } else if (arg === "--port") {
      const rawPort = optionValue(argv, ++i, "--port requires a port number.");
      const parsed = /^\d+$/.test(rawPort) ? Number(rawPort) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid port: ${rawPort}`);
      }
      port = parsed;
    } else if (arg === "--sessions-dir") {
      sessionsDir = optionValue(argv, ++i, "--sessions-dir requires a directory.");
    } else if (arg === "--owner") {
      ownerBin = optionValue(argv, ++i, "--owner requires a binary path.");
    } else if (arg === "--presets") {
      presetsFile = optionValue(argv, ++i, "--presets requires a JSON file path.");
    } else if (arg === "--config") {
      configPath = optionValue(argv, ++i, "--config requires a file path.");
    } else if (arg === "--public-url" || arg === "--url") {
      publicUrl = publicUrlValue(argv, ++i, arg);
    } else if (arg === "--demo") {
      demo = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return {
    command: "start",
    host,
    port,
    sessionsDir,
    ownerBin,
    presetsFile,
    configPath,
    publicUrl,
    demo,
  };
}

async function main(): Promise<void> {
  let parsed: ParsedServiceArgs;
  try {
    parsed = parseServiceCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  if (parsed.command === "help") {
    console.log(HELP_TEXT);
    return;
  }
  if (parsed.command === "version") {
    console.log(VERSION);
    return;
  }

  if (parsed.command === "token") {
    const cfg = parsed.rotate
      ? rotateServiceToken(parsed.configPath)
      : loadOrCreateServiceConfig(parsed.configPath);
    const baseUrl = parsed.publicUrl ?? "http://127.0.0.1:7337";
    console.log(
      JSON.stringify(
        {
          host_id: cfg.host_id,
          token: cfg.token,
          config_path: cfg.configPath,
          pairing_uri: formatPairingUri(baseUrl, cfg.token),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (parsed.command === "search") {
    const output = await runSearchCommand({ ...parsed, sessionsDir: parsed.sessionsDir ?? defaultSessionsDir() });
    console.log(output);
    return;
  }

  const service = await startChatService({
    host: parsed.host,
    port: parsed.port,
    sessionsDir: parsed.sessionsDir,
    ownerBin: parsed.ownerBin,
    customPresetsFile: parsed.presetsFile,
    configPath: parsed.configPath,
    demo: parsed.demo,
  });

  const pairingBase = parsed.publicUrl ?? service.url;
  console.log(
    JSON.stringify({
      host_id: service.hostId,
      url: service.url,
      port: service.port,
      demo: service.demo,
      token: service.token,
      pairing_uri: formatPairingUri(pairingBase, service.token),
    }),
  );

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    service.stop(true);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGHUP", shutdown);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
