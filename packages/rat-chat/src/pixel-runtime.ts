import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GENERATED_PIXEL_APP_CJS } from "./assets.generated";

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

export function runSetup(): number {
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
export function stopGui(): void {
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

export async function runPixelHost(bridgeUrl: string, transparent: boolean, theme?: string): Promise<number> {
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
