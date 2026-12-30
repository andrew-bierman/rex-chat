#!/usr/bin/env bun
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { HELP_TEXT, parseCliArgs, type ParsedArgs } from "./cli-args";
import { OwnerClient, OwnerError } from "./owner";
import {
  buildAugmentedPath,
  findJsRuntime,
  findPixelPackageDir,
  getLegacyPixelBootstrapDir,
  getPixelBootstrapDir,
  resolvePixelAppEntry,
  resolvePixelBinPath,
  runPixelHost,
  runSetup,
  stopGui,
} from "./pixel-runtime";
import { startBridgeServer } from "./server";
import { RexTerminalMirrorTransport, startMirrorBridgeServer } from "./tui-mirror";
import { VERSION } from "./version";

export {
  buildAugmentedPath,
  findJsRuntime,
  findPixelPackageDir,
  getLegacyPixelBootstrapDir,
  getPixelBootstrapDir,
  parseCliArgs,
  resolvePixelAppEntry,
  resolvePixelBinPath,
  type ParsedArgs,
};

async function spawnDetachedOwner(
  owner: OwnerClient,
  ownerBin: string,
  ownerArgs: string[],
  originBlock?: string,
): Promise<void> {
  fs.mkdirSync(owner.stateDir, { recursive: true, mode: 0o700 });
  const stderrLogPath = path.join(owner.stateDir, "owner.stderr.log");
  const stderrFd = fs.openSync(stderrLogPath, "w+", 0o600);

  let child: ChildProcess;
  try {
    child = spawn(ownerBin, [owner.stateDir, ...ownerArgs], {
      stdio: ["ignore", "ignore", stderrFd],
      detached: true,
      env: {
        ...process.env,
        PATH: buildAugmentedPath(),
        ...(originBlock ? { RAT_ORIGIN_BLOCK: originBlock } : {}),
      },
    });
  } catch (err) {
    fs.closeSync(stderrFd);
    throw err;
  }

  let spawnError: Error | null = null;
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  child.once("error", (err) => {
    spawnError = err;
  });
  child.once("exit", (code, signal) => {
    exitInfo = { code, signal };
  });

  const readStderrDetail = (): string => {
    try {
      return fs.readFileSync(stderrLogPath, "utf8").trim();
    } catch {
      return "";
    }
  };

  try {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new Error(`Failed to spawn ${ownerBin}: ${(spawnError as Error).message}`);
      }
      const currentExit = exitInfo as { code: number | null; signal: NodeJS.Signals | null } | null;
      if (currentExit) {
        const detail = readStderrDetail();
        const status =
          currentExit.signal !== null ? `signal ${currentExit.signal}` : `exit code ${currentExit.code ?? 1}`;
        throw new Error(
          `${ownerBin} exited (${status}) before creating ${owner.socketPath}${detail ? `: ${detail}` : ""}`,
        );
      }
      try {
        await owner.discover();
        child.unref();
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    child.kill("SIGTERM");
    const detail = readStderrDetail();
    throw new Error(
      `Timed out waiting for ${ownerBin} at ${owner.socketPath}${detail ? `: ${detail}` : "."}`,
    );
  } finally {
    fs.closeSync(stderrFd);
  }
}

export function hasSavedSession(stateDir: string): boolean {
  return (
    fs.existsSync(path.join(stateDir, "launch.json")) &&
    fs.existsSync(path.join(stateDir, "journal"))
  );
}

async function ensureOwnerReady(
  owner: OwnerClient,
  ownerBin: string,
  agentArgs: string[],
  sessionId?: string,
  originBlock?: string,
): Promise<void> {
  try {
    await owner.discover();
    return;
  } catch (err) {
    // An owner that is only slow still holds its lock; starting another fails.
    if (err instanceof OwnerError && err.code === "timeout") throw err;
    const canResume = hasSavedSession(owner.stateDir);
    if (!canResume && agentArgs.length === 0) {
      throw new Error(
        `No running rat-rex-owner at ${owner.socketPath}. Pass "-- <agent> ..." to start one.`,
      );
    }
    const ownerArgs = canResume
      ? ["resume"]
      : sessionId
        ? ["attach", sessionId, ...agentArgs]
        : ["create", ...agentArgs];
    await spawnDetachedOwner(owner, ownerBin, ownerArgs, originBlock);
  }
}

async function ensureOwnerOpenOrResume(
  owner: OwnerClient,
  ownerBin: string,
  forceResume = false,
  originBlock?: string,
): Promise<void> {
  if (!forceResume) {
    try {
      await owner.discover();
      return;
    } catch (err) {
      if (err instanceof OwnerError && err.code === "timeout") throw err;
      if (!hasSavedSession(owner.stateDir)) {
        throw err;
      }
    }
  } else if (!hasSavedSession(owner.stateDir)) {
    throw new Error(`No saved session (launch.json + journal) found at ${owner.stateDir}.`);
  }

  await spawnDetachedOwner(owner, ownerBin, ["resume"], originBlock);
}

function registerBridgeSignals(shutdown: () => void): void {
  process.on("SIGINT", () => {
    shutdown();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    shutdown();
    process.exit(143);
  });
  process.on("SIGHUP", () => {
    shutdown();
    process.exit(129);
  });
}

async function runBridgeServe(
  bridge: { url: string; token: string; port: number },
  theme?: string,
): Promise<number> {
  const serveUrl =
    theme && theme !== "auto"
      ? `${bridge.url}&themePreset=${encodeURIComponent(theme)}`
      : bridge.url;
  process.stdout.write(
    JSON.stringify({ url: serveUrl, token: bridge.token, port: bridge.port }) + "\n",
  );
  await new Promise(() => {
    // Keep running until SIGINT / SIGTERM / SIGHUP
  });
  return 0;
}

async function main(): Promise<number> {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.command === "help") {
    process.stdout.write(HELP_TEXT);
    return 0;
  }
  if (parsed.command === "version") {
    process.stdout.write(`rat-chat ${VERSION}\n`);
    return 0;
  }
  if (parsed.command === "setup") {
    return runSetup();
  }

  if (parsed.command === "mirror") {
    const transport = new RexTerminalMirrorTransport({
      sessionId: parsed.rexSession!,
      blockId: parsed.rexBlock!,
      server: parsed.rexServer,
      agent: parsed.agentName,
      cwd: parsed.cwd,
    });
    const bridge = await startMirrorBridgeServer({ transport, port: parsed.port });
    const shutdown = () => {
      stopGui();
      bridge.stop(true);
    };
    registerBridgeSignals(shutdown);

    if (parsed.serveOnly) {
      return runBridgeServe(bridge, parsed.theme);
    }

    try {
      return await runPixelHost(bridge.url, parsed.transparent, parsed.theme);
    } finally {
      shutdown();
    }
  }

  const stateDir = parsed.stateDir!;
  const owner = new OwnerClient(stateDir);

  if (parsed.command === "new") {
    await ensureOwnerReady(owner, parsed.ownerBin, parsed.agentArgs, parsed.sessionId, parsed.originBlock);
  } else if (parsed.command === "resume") {
    await ensureOwnerOpenOrResume(owner, parsed.ownerBin, true, parsed.originBlock);
  } else {
    await ensureOwnerOpenOrResume(owner, parsed.ownerBin, false, parsed.originBlock);
  }

  const bridge = await startBridgeServer({ owner, port: parsed.port });

  const shutdown = () => {
    stopGui();
    bridge.stop(true);
  };
  registerBridgeSignals(shutdown);

  if (parsed.command === "serve") {
    return runBridgeServe(bridge, parsed.theme);
  }

  try {
    return await runPixelHost(bridge.url, parsed.transparent, parsed.theme);
  } finally {
    shutdown();
  }
}

if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`rat-chat: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
