#!/usr/bin/env bun
import { startChatService } from "./service";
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
  rat-service --help | --version

Commands:
  start   Start the multi-session /v1/* HTTP+SSE server (default 127.0.0.1:7337)
  token   Print or rotate the persistent host Bearer token & pairing URI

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
        if (i + 1 >= argv.length) throw new Error("--config requires a path.");
        configPath = argv[++i];
      } else if (arg === "--url" || arg === "--public-url") {
        if (i + 1 >= argv.length) throw new Error(`${arg} requires a URL.`);
        publicUrl = argv[++i];
      } else {
        throw new Error(`Unknown option for token: ${arg}`);
      }
    }
    return { command: "token", rotate, configPath, publicUrl };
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
      if (i + 1 >= argv.length) throw new Error("--host requires an address.");
      host = argv[++i];
    } else if (arg === "--port") {
      if (i + 1 >= argv.length) throw new Error("--port requires a port number.");
      const parsed = Number(argv[++i]);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid port: ${argv[i]}`);
      }
      port = parsed;
    } else if (arg === "--sessions-dir") {
      if (i + 1 >= argv.length) throw new Error("--sessions-dir requires a directory.");
      sessionsDir = argv[++i];
    } else if (arg === "--owner") {
      if (i + 1 >= argv.length) throw new Error("--owner requires a binary path.");
      ownerBin = argv[++i];
    } else if (arg === "--presets") {
      if (i + 1 >= argv.length) throw new Error("--presets requires a JSON file path.");
      presetsFile = argv[++i];
    } else if (arg === "--config") {
      if (i + 1 >= argv.length) throw new Error("--config requires a file path.");
      configPath = argv[++i];
    } else if (arg === "--public-url" || arg === "--url") {
      if (i + 1 >= argv.length) throw new Error(`${arg} requires a URL.`);
      publicUrl = argv[++i];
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

  const shutdown = () => {
    service.stop(true);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
