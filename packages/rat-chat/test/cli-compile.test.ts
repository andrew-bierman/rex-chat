import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pkg from "../package.json" with { type: "json" };
import { startMockOwner, type MockOwnerController } from "./mock-owner";
import {
  findJsRuntime,
  findPixelPackageDir,
  getLegacyPixelBootstrapDir,
  getPixelBootstrapDir,
  parseCliArgs,
  resolvePixelBinPath,
} from "../src/cli";

const BINARY_PATH = path.resolve(import.meta.dir, "../dist/rat-chat");
const PIXEL_APP_PATH = path.resolve(import.meta.dir, "../dist/pixel-app.cjs");

let mockOwner: MockOwnerController | null = null;

afterEach(async () => {
  if (mockOwner) {
    await mockOwner.close();
    mockOwner = null;
  }
});

describe("compiled dist/rat-chat binary", () => {
  test("dist/rat-chat --help and --version work", async () => {
    expect(fs.existsSync(BINARY_PATH)).toBe(true);

    const helpProc = Bun.spawn([BINARY_PATH, "--help"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const helpOut = await new Response(helpProc.stdout).text();
    const helpCode = await helpProc.exited;
    expect(helpCode).toBe(0);
    expect(helpOut).toContain("Usage:");
    expect(helpOut).toContain("rat-chat serve");

    const verProc = Bun.spawn([BINARY_PATH, "--version"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const verOut = await new Response(verProc.stdout).text();
    const verCode = await verProc.exited;
    expect(verCode).toBe(0);
    expect(verOut.trim()).toBe(`rat-chat ${pkg.version}`);
  });

  test("dist/rat-chat serve <stateDir> prints JSON and serves /api/state", async () => {
    mockOwner = await startMockOwner();
    const proc = Bun.spawn([BINARY_PATH, "serve", mockOwner.stateDir], {
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let line = "";
      while (!line.includes("\n")) {
        const { done, value } = await reader.read();
        if (done) break;
        line += decoder.decode(value, { stream: true });
      }
      reader.releaseLock();

      const info = JSON.parse(line.trim()) as { url: string; token: string; port: number };
      expect(info.port).toBeGreaterThan(0);
      expect(info.token.length).toBe(64);
      expect(info.url).toContain(`http://127.0.0.1:${info.port}/?token=${info.token}`);

      const res = await fetch(`http://127.0.0.1:${info.port}/api/state`, {
        headers: {
          "X-Rat-Token": info.token,
          "X-Rat-Panel": "1",
        },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { session: string };
      expect(body.session).toBe("acp-test-123");
    } finally {
      proc.kill("SIGTERM");
      await proc.exited;
    }
  });

  test("dist/rat-chat serve shuts down cleanly on SIGHUP", async () => {
    mockOwner = await startMockOwner();
    const proc = Bun.spawn([BINARY_PATH, "serve", mockOwner.stateDir], {
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let line = "";
      while (!line.includes("\n")) {
        const { done, value } = await reader.read();
        if (done) break;
        line += decoder.decode(value, { stream: true });
      }
      reader.releaseLock();

      const info = JSON.parse(line.trim()) as { port: number };
      expect(info.port).toBeGreaterThan(0);

      proc.kill("SIGHUP");
      const exitCode = await proc.exited;
      expect(exitCode).toBe(129);
    } finally {
      proc.kill("SIGKILL");
      await proc.exited;
    }
  });

  test("parseCliArgs supports setup and findPixelPackageDir respects PIXEL_PACKAGE_DIR and XDG_DATA_HOME", () => {
    expect(parseCliArgs(["setup"]).command).toBe("setup");

    const prevPkgDir = process.env.PIXEL_PACKAGE_DIR;
    const prevXdg = process.env.XDG_DATA_HOME;
    try {
      process.env.PIXEL_PACKAGE_DIR = "/tmp/custom-pixel-pkg";
      expect(findPixelPackageDir()).toBe("/tmp/custom-pixel-pkg");
      delete process.env.PIXEL_PACKAGE_DIR;

      process.env.XDG_DATA_HOME = "/Users/andrewbierman/.cache/rat-pixel/xdg-test";
      expect(getPixelBootstrapDir()).toBe(
        "/Users/andrewbierman/.cache/rat-pixel/xdg-test/rex-pixel",
      );
      expect(getLegacyPixelBootstrapDir()).toBe(
        "/Users/andrewbierman/.cache/rat-pixel/xdg-test/rat-chat/pixel",
      );
    } finally {
      if (prevPkgDir !== undefined) process.env.PIXEL_PACKAGE_DIR = prevPkgDir;
      else delete process.env.PIXEL_PACKAGE_DIR;
      if (prevXdg !== undefined) process.env.XDG_DATA_HOME = prevXdg;
      else delete process.env.XDG_DATA_HOME;
    }
  });

  test("findPixelPackageDir prefers <xdg>/rex-pixel over <xdg>/rat-chat/pixel", () => {
    const prevPkgDir = process.env.PIXEL_PACKAGE_DIR;
    const prevXdg = process.env.XDG_DATA_HOME;
    const cacheBase = path.join(os.homedir(), ".cache", "rex-pixel", "tmp");
    fs.mkdirSync(cacheBase, { recursive: true });
    const tmpXdg = fs.mkdtempSync(path.join(cacheBase, "rat-chat-xdg-"));
    try {
      delete process.env.PIXEL_PACKAGE_DIR;
      process.env.XDG_DATA_HOME = tmpXdg;

      const sharedPkg = path.join(tmpXdg, "rex-pixel", "node_modules", "@zenbu-labs", "pixel");
      const legacyPkg = path.join(tmpXdg, "rat-chat", "pixel", "node_modules", "@zenbu-labs", "pixel");
      fs.mkdirSync(path.join(sharedPkg, "dist"), { recursive: true });
      fs.mkdirSync(path.join(legacyPkg, "dist"), { recursive: true });
      fs.writeFileSync(path.join(sharedPkg, "dist", "bootstrap.js"), "");
      fs.writeFileSync(path.join(legacyPkg, "dist", "bootstrap.js"), "");

      expect(findPixelPackageDir([])).toBe(sharedPkg);

      fs.rmSync(path.join(tmpXdg, "rex-pixel"), { recursive: true, force: true });
      expect(findPixelPackageDir([])).toBe(legacyPkg);
    } finally {
      fs.rmSync(tmpXdg, { recursive: true, force: true });
      if (prevPkgDir !== undefined) process.env.PIXEL_PACKAGE_DIR = prevPkgDir;
      else delete process.env.PIXEL_PACKAGE_DIR;
      if (prevXdg !== undefined) process.env.XDG_DATA_HOME = prevXdg;
      else delete process.env.XDG_DATA_HOME;
    }
  });

  test("resolvePixelBinPath returns dist/bin.js when present and null when missing", () => {
    const cacheBase = path.join(os.homedir(), ".cache", "rex-pixel", "tmp");
    fs.mkdirSync(cacheBase, { recursive: true });
    const tmpPkg = fs.mkdtempSync(path.join(cacheBase, "rat-chat-bin-"));
    try {
      expect(resolvePixelBinPath(tmpPkg)).toBeNull();

      const distDir = path.join(tmpPkg, "dist");
      fs.mkdirSync(distDir, { recursive: true });
      const binPath = path.join(distDir, "bin.js");
      fs.writeFileSync(binPath, "#!/usr/bin/env node\n");

      expect(resolvePixelBinPath(tmpPkg)).toBe(binPath);
    } finally {
      fs.rmSync(tmpPkg, { recursive: true, force: true });
    }
  });

  test("findJsRuntime finds executable bun or node in PATH", () => {
    const prevPath = process.env.PATH;
    const cacheBase = path.join(os.homedir(), ".cache", "rex-pixel", "tmp");
    fs.mkdirSync(cacheBase, { recursive: true });
    const tmpBin = fs.mkdtempSync(path.join(cacheBase, "rat-chat-path-"));
    try {
      const nodeBin = path.join(tmpBin, "node");
      fs.writeFileSync(nodeBin, "#!/bin/sh\nexit 0\n");
      fs.chmodSync(nodeBin, 0o755);

      process.env.PATH = tmpBin;
      expect(findJsRuntime()).toBe(nodeBin);

      const bunBin = path.join(tmpBin, "bun");
      fs.writeFileSync(bunBin, "#!/bin/sh\nexit 0\n");
      fs.chmodSync(bunBin, 0o755);
      expect(findJsRuntime()).toBe(bunBin);

      // Non-executable file should be skipped in favor of valid node
      fs.chmodSync(bunBin, 0o644);
      expect(findJsRuntime()).toBe(nodeBin);
    } finally {
      fs.rmSync(tmpBin, { recursive: true, force: true });
      if (prevPath !== undefined) process.env.PATH = prevPath;
      else delete process.env.PATH;
    }
  });

  test("dist/pixel-app.cjs starts when process.versions.electron is present even via require()", async () => {
    expect(fs.existsSync(PIXEL_APP_PATH)).toBe(true);
    const built = fs.readFileSync(PIXEL_APP_PATH, "utf8");
    expect(built).toContain("process.versions?.electron");

    const mockPixelPrelude = [
      `Bun.plugin({ name: "mock-pixel", setup(b) {`,
      `b.module("@zenbu-labs/pixel", () => ({ exports: {`,
      `createRoot: () => { console.log("PIXEL_STARTED"); return { render() {}, stop() {} }; },`,
      `WebView: () => null`,
      `}, loader: "object" }));`,
      `} });`,
    ].join(" ");

    // Without process.versions.electron, require() must not auto-start
    const nonElectronProc = Bun.spawn(
      [process.execPath, "-e", `${mockPixelPrelude} require(${JSON.stringify(PIXEL_APP_PATH)});`],
      {
        env: { ...process.env, RAT_BRIDGE_URL: "http://127.0.0.1:1234" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const nonElectronOut = await new Response(nonElectronProc.stdout).text();
    const nonElectronCode = await nonElectronProc.exited;
    expect(nonElectronCode).toBe(0);
    expect(nonElectronOut).not.toContain("PIXEL_STARTED");

    // With process.versions.electron, require() must call startPixelApp()
    const electronProc = Bun.spawn(
      [
        process.execPath,
        "-e",
        `Object.defineProperty(process.versions, "electron", { value: "35.0.0", configurable: true }); ${mockPixelPrelude} require(${JSON.stringify(PIXEL_APP_PATH)});`,
      ],
      {
        env: { ...process.env, RAT_BRIDGE_URL: "http://127.0.0.1:1234" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const electronOut = await new Response(electronProc.stdout).text();
    const electronCode = await electronProc.exited;
    expect(electronCode).toBe(0);
    expect(electronOut).toContain("PIXEL_STARTED");
  });

  test("buildAugmentedPath appends Homebrew, bun, and mise shims to minimal launchd PATH", async () => {
    const { buildAugmentedPath } = await import("../src/cli");
    const result = buildAugmentedPath("/usr/bin:/bin");
    const parts = result.split(path.delimiter);
    expect(parts.slice(0, 2)).toEqual(["/usr/bin", "/bin"]);
    expect(parts).toContain("/opt/homebrew/bin");
    expect(parts).toContain("/usr/local/bin");
    expect(parts.some((p) => p.endsWith("/.bun/bin"))).toBe(true);
    expect(parts.some((p) => p.endsWith("/.local/share/mise/shims"))).toBe(true);
  });

  test("parseCliArgs parses --session-id for attach mode", async () => {
    const { parseCliArgs } = await import("../src/cli");
    const parsed = parseCliArgs([
      "new",
      "/tmp/rat-state",
      "--session-id",
      "ses_abc123",
      "--",
      "/usr/bin/agy",
      "acp",
    ]);
    expect(parsed.command).toBe("new");
    expect(parsed.sessionId).toBe("ses_abc123");
    expect(parsed.agentArgs).toEqual(["/usr/bin/agy", "acp"]);
  });

  test("parseCliArgs leaves help and version flags after -- to the agent", async () => {
    const { parseCliArgs } = await import("../src/cli");
    for (const flag of ["-v", "--version", "-h", "--help"]) {
      const parsed = parseCliArgs(["new", "/tmp/rat-state", "--", "/usr/bin/agent", "--serve", flag]);
      expect(parsed.command).toBe("new");
      expect(parsed.agentArgs).toEqual(["/usr/bin/agent", "--serve", flag]);
    }
    expect(parseCliArgs(["new", "/tmp/rat-state", "-v", "--", "/usr/bin/agent"]).command).toBe("version");
    expect(parseCliArgs(["--help"]).command).toBe("help");
    expect(parseCliArgs([]).command).toBe("help");
    expect(parseCliArgs(["--", "/usr/bin/agent"]).command).toBe("help");
  });

  test("parseCliArgs parses --origin-block on new and open", async () => {
    const { parseCliArgs } = await import("../src/cli");
    const newParsed = parseCliArgs([
      "new",
      "/tmp/rat-state",
      "--origin-block",
      "block:abc",
      "--",
      "/usr/bin/agy",
      "acp",
    ]);
    expect(newParsed.originBlock).toBe("block:abc");

    const openParsed = parseCliArgs([
      "open",
      "/tmp/rat-state",
      "--origin-block",
      "block:xyz",
    ]);
    expect(openParsed.originBlock).toBe("block:xyz");
  });

  test("parseCliArgs rejects unexpected extra arguments for setup", async () => {
    const { parseCliArgs } = await import("../src/cli");
    expect(() => parseCliArgs(["setup", "--bogus"])).toThrow("Unexpected argument for setup: --bogus");
    expect(() => parseCliArgs(["serve", "/tmp/rat-state", "--port", "1e2"])).toThrow("Invalid port: 1e2");
    expect(() => parseCliArgs(["serve", "/tmp/rat-state", "--port", "0x10"])).toThrow("Invalid port: 0x10");
    expect(() => parseCliArgs(["serve", "/tmp/rat-state", "--port", "-1"])).toThrow("Invalid port: -1");
    expect(() => parseCliArgs(["serve", "/tmp/rat-state", "--port", "65536"])).toThrow("Invalid port: 65536");
    expect(() => parseCliArgs(["mirror", "--session", "s1"])).toThrow(
      'Missing "--session <rex-session> --block <rex-block>" for "mirror".',
    );
    expect(() => parseCliArgs(["mirror", "--session", "s1", "--block", "b1", "extra"])).toThrow(
      "Unexpected argument for mirror: extra",
    );
  });

  test("parseCliArgs reads RAT_THEME and RAT_ORIGIN_BLOCK defaults", async () => {
    const prevTheme = process.env.RAT_THEME;
    const prevOrigin = process.env.RAT_ORIGIN_BLOCK;
    try {
      process.env.RAT_THEME = "amber";
      process.env.RAT_ORIGIN_BLOCK = "block:env-1";
      const { parseCliArgs } = await import("../src/cli");
      const parsed = parseCliArgs(["open", "/tmp/rat-state"]);
      expect(parsed.theme).toBe("amber");
      expect(parsed.originBlock).toBe("block:env-1");
    } finally {
      if (prevTheme !== undefined) process.env.RAT_THEME = prevTheme;
      else delete process.env.RAT_THEME;
      if (prevOrigin !== undefined) process.env.RAT_ORIGIN_BLOCK = prevOrigin;
      else delete process.env.RAT_ORIGIN_BLOCK;
    }
  });

  test("hasSavedSession requires both launch.json and journal", async () => {
    const { hasSavedSession } = await import("../src/cli");
    const cacheBase = path.join(os.homedir(), ".cache", "rex-pixel", "tmp");
    fs.mkdirSync(cacheBase, { recursive: true });
    const dir = fs.mkdtempSync(path.join(cacheBase, "rat-chat-saved-"));
    try {
      expect(hasSavedSession(dir)).toBe(false);
      fs.writeFileSync(path.join(dir, "launch.json"), "{}\n");
      expect(hasSavedSession(dir)).toBe(false);
      fs.writeFileSync(path.join(dir, "journal"), "");
      expect(hasSavedSession(dir)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
