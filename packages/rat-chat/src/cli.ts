#!/usr/bin/env bun
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GENERATED_PIXEL_APP_CJS } from "./assets.generated";
import { OwnerClient, OwnerError } from "./owner";
import { startBridgeServer } from "./server";
import { RexTerminalMirrorTransport, startMirrorBridgeServer } from "./tui-mirror";
import { VERSION } from "./version";


const HELP_TEXT = `rat-chat v${VERSION}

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

interface ParsedArgs {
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

function findDirUpwards(startDir: string, predicate: (dir: string) => boolean): string | null {
  let dir = path.resolve(startDir);
  while (true) {
    if (predicate(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function getPixelBootstrapDir(): string {
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(dataHome, "rex-pixel");
}

export function getLegacyPixelBootstrapDir(): string {
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(dataHome, "rat-chat", "pixel");
}

function hasPixelPackage(pkgDir: string): boolean {
  return fs.existsSync(path.join(pkgDir, "dist", "bootstrap.js"));
}

export function findPixelPackageDir(
  roots: string[] = [path.dirname(process.execPath), import.meta.dir, process.cwd()],
): string {
  if (process.env.PIXEL_PACKAGE_DIR) {
    return path.resolve(process.env.PIXEL_PACKAGE_DIR);
  }
  for (const start of roots) {
    const found = findDirUpwards(start, (dir) =>
      hasPixelPackage(path.join(dir, "node_modules", "@zenbu-labs", "pixel")),
    );
    if (found) {
      return path.join(found, "node_modules", "@zenbu-labs", "pixel");
    }
  }

  const extraCandidates = [
    path.join(getPixelBootstrapDir(), "node_modules", "@zenbu-labs", "pixel"),
    path.join(getLegacyPixelBootstrapDir(), "node_modules", "@zenbu-labs", "pixel"),
    path.join(os.homedir(), ".bun", "install", "global", "node_modules", "@zenbu-labs", "pixel"),
    "/opt/homebrew/lib/node_modules/@zenbu-labs/pixel",
    "/usr/local/lib/node_modules/@zenbu-labs/pixel",
  ];
  for (const candidate of extraCandidates) {
    if (hasPixelPackage(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    "Could not locate @zenbu-labs/pixel runtime. Run `rat-chat setup` or set PIXEL_PACKAGE_DIR / PIXEL_ELECTRON_APP.",
  );
}

function runSetup(): number {
  const dir = getPixelBootstrapDir();
  fs.mkdirSync(dir, { recursive: true });
  const setupTmpDir = path.join(dir, ".tmp");
  fs.mkdirSync(setupTmpDir, { recursive: true });
  const setupEnv = {
    ...process.env,
    TMPDIR: setupTmpDir,
    TEMP: setupTmpDir,
    TMP: setupTmpDir,
  };
  const manifestPath = path.join(dir, "package.json");
  if (!fs.existsSync(manifestPath)) {
    fs.writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          name: "rex-pixel-runtime",
          private: true,
          trustedDependencies: ["@zenbu-labs/pixel"],
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
  }
  try {
    process.stdout.write(`Installing @zenbu-labs/pixel runtime into ${dir}...\n`);
    const res = spawnSync("bun", ["add", "@zenbu-labs/pixel"], {
      cwd: dir,
      stdio: "inherit",
      env: setupEnv,
    });
    if (res.error) {
      process.stderr.write(`rat-chat: setup needs "bun" on PATH (${res.error.message}).\n`);
      return 1;
    }
    if (res.status !== 0) {
      return res.status ?? 1;
    }
    const postinstall = path.join(dir, "node_modules", "@zenbu-labs", "pixel", "scripts", "postinstall.mjs");
    const marker = path.join(dir, "node_modules", "@zenbu-labs", "pixel", "electron", "dist", ".zenbu-electron-sha256");
    if (fs.existsSync(postinstall) && !fs.existsSync(marker)) {
      const postRes = spawnSync("node", [postinstall], {
        cwd: dir,
        stdio: "inherit",
        env: setupEnv,
      });
      if (postRes.error) {
        process.stderr.write(`rat-chat: setup needs "node" on PATH (${postRes.error.message}).\n`);
        return 1;
      }
      if (postRes.status !== 0) {
        return postRes.status ?? 1;
      }
    }
    process.stdout.write("PixelGUI runtime is ready.\n");
    return 0;
  } finally {
    fs.rmSync(setupTmpDir, { recursive: true, force: true });
  }
}

function resolveAppExecutable(appPath: string): string {
  if (!appPath.endsWith(".app")) {
    if (!fs.existsSync(appPath)) {
      throw new Error(`PIXEL_ELECTRON_APP does not exist: ${appPath}`);
    }
    return appPath;
  }
  const plist = path.join(appPath, "Contents", "Info.plist");
  let executableName: string;
  try {
    executableName = execFileSync(
      "plutil",
      ["-extract", "CFBundleExecutable", "raw", "-o", "-", plist],
      { encoding: "utf8" },
    ).trim();
  } catch {
    throw new Error(`Invalid .app bundle (missing CFBundleExecutable in ${plist}).`);
  }
  const bin = path.join(appPath, "Contents", "MacOS", executableName);
  if (!fs.existsSync(bin)) {
    throw new Error(`Electron executable not found inside bundle: ${bin}`);
  }
  return bin;
}

function resolveElectronBinary(pixelPkgDir: string): string {
  const override = process.env.PIXEL_ELECTRON_APP;
  if (override) {
    return resolveAppExecutable(override);
  }
  const distDir = path.join(pixelPkgDir, "electron", "dist");
  const marker = path.join(distDir, ".zenbu-electron-sha256");
  const bin =
    process.platform === "darwin"
      ? path.join(distDir, "Electron.app", "Contents", "MacOS", "pixel")
      : path.join(distDir, "pixel");

  if (!fs.existsSync(marker) || !fs.existsSync(bin)) {
    throw new Error(
      `PixelGUI Electron binary is not installed at ${distDir}.\n` +
        `Run \`node ${path.join(pixelPkgDir, "scripts", "postinstall.mjs")}\` or set PIXEL_ELECTRON_APP=/path/to/Electron.app.`,
    );
  }
  return bin;
}

export function resolvePixelAppEntry(): string {
  const dirs = new Set<string>([path.dirname(process.execPath)]);
  try {
    dirs.add(path.dirname(fs.realpathSync(process.execPath)));
  } catch {
    // Ignore realpath failures
  }
  dirs.add(path.resolve(import.meta.dir, "../dist"));
  dirs.add(path.resolve(process.cwd(), "dist"));

  for (const dir of dirs) {
    for (const file of ["pixel-app.cjs", "pixel-app.js"]) {
      const candidate = path.join(dir, file);
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  if (GENERATED_PIXEL_APP_CJS.length > 0) {
    const cacheHome = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
    const cacheDir = path.join(cacheHome, "rex-chat");
    fs.mkdirSync(cacheDir, { recursive: true });
    const hash = crypto.createHash("sha256").update(GENERATED_PIXEL_APP_CJS).digest("hex").slice(0, 16);
    const materialized = path.join(cacheDir, `pixel-app-${hash}.cjs`);
    if (!fs.existsSync(materialized)) {
      const tempPath = `${materialized}.${process.pid}.tmp`;
      fs.writeFileSync(tempPath, GENERATED_PIXEL_APP_CJS, "utf8");
      fs.renameSync(tempPath, materialized);
    }
    return materialized;
  }

  throw new Error(
    "Could not find dist/pixel-app.cjs. Run `bun run build` in packages/rat-chat first.",
  );
}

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

function isExecutableFile(filePath: string): boolean {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function buildAugmentedPath(existingPath = process.env.PATH ?? ""): string {
  const home = os.homedir();
  const extraDirs = [
    path.join(home, ".local", "bin"),
    path.join(home, ".bun", "bin"),
    path.join(home, ".opencode", "bin"),
    path.join(home, ".local", "share", "mise", "shims"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const dir of [...existingPath.split(path.delimiter), ...extraDirs]) {
    if (dir && !seen.has(dir)) {
      seen.add(dir);
      dirs.push(dir);
    }
  }
  return dirs.join(path.delimiter);
}

export function findJsRuntime(): string | null {
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const name of ["bun", "node"]) {
    for (const dir of pathDirs) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  const home = os.homedir();
  const fallbackCandidates = [
    path.join(home, ".bun", "bin", "bun"),
    "/opt/homebrew/bin/bun",
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
    path.join(home, ".local", "share", "mise", "shims", "bun"),
    path.join(home, ".local", "share", "mise", "shims", "node"),
  ];
  for (const candidate of fallbackCandidates) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  return null;
}

export function resolvePixelBinPath(pixelPkgDir: string): string | null {
  const binPath = path.join(pixelPkgDir, "dist", "bin.js");
  return fs.existsSync(binPath) ? binPath : null;
}

let guiChild: ChildProcess | null = null;

/** Ends the GUI with us; a signal sent only to this process does not reach it. */
function stopGui(): void {
  if (guiChild && guiChild.exitCode === null && guiChild.signalCode === null) guiChild.kill("SIGTERM");
}

function waitForChildExit(child: ChildProcess): Promise<number> {
  guiChild = child;
  return new Promise<number>((resolve, reject) => {
    child.on("error", (err) => reject(err));
    child.on("close", (code, signal) => {
      resolve(code ?? (signal ? 128 : 0));
    });
  });
}

async function runPixelHost(bridgeUrl: string, transparent: boolean, theme?: string): Promise<number> {
  const pixelPkgDir = findPixelPackageDir();
  const entry = resolvePixelAppEntry();

  const env: Record<string, string | undefined> = {
    ...process.env,
    PATH: buildAugmentedPath(),
    RAT_BRIDGE_URL: bridgeUrl,
    RAT_TRANSPARENT: transparent ? "1" : "0",
    ...(theme ? { RAT_THEME: theme } : {}),
  };
  delete env.ELECTRON_RUN_AS_NODE;

  const pixelBin = resolvePixelBinPath(pixelPkgDir);
  const jsRuntime = findJsRuntime();

  if (pixelBin && jsRuntime) {
    // The URL carries the bridge token, and arguments are visible to every
    // local user. The app reads RAT_BRIDGE_URL from its environment instead.
    const args = [pixelBin, entry, "--"];
    if (transparent) args.push("--transparent");
    if (theme) args.push("--theme", theme);

    const child = spawn(jsRuntime, args, {
      stdio: "inherit",
      env,
    });
    return waitForChildExit(child);
  }

  if (process.stdin.isTTY && !env.PIXEL_TTY) {
    try {
      const tty = execFileSync("tty", {
        stdio: ["inherit", "pipe", "ignore"],
        encoding: "utf8",
      }).trim();
      if (tty.startsWith("/dev/")) {
        env.PIXEL_TTY = tty;
      }
    } catch {
      // Ignore tty detection failures when stdin has no controlling tty
    }
  }

  const electronBin = resolveElectronBinary(pixelPkgDir);
  const bootstrap = path.join(pixelPkgDir, "dist", "bootstrap.js");
  const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  const logPath = path.join(stateHome, "pixel", "logs", "rat-chat.stderr.log");
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const stderrFd = fs.openSync(logPath, "a");

  try {
    const args = [bootstrap, entry];
    if (transparent) args.push("--transparent");
    if (theme) args.push("--theme", theme);

    const child = spawn(electronBin, args, {
      stdio: ["inherit", "inherit", stderrFd],
      env,
    });
    return await waitForChildExit(child);
  } finally {
    fs.closeSync(stderrFd);
  }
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
