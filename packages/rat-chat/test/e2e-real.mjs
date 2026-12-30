import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { findChromiumExecutable, loadPlaywright } from "./e2e-support.mjs";

async function waitForBridgeJson(proc) {
  let buf = "";
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for serve JSON. Output: ${buf}`)), 15000);
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      buf += chunk;
      const idx = buf.indexOf("\n");
      if (idx >= 0) {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(buf.slice(0, idx).trim()));
        } catch (err) {
          reject(err);
        }
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`rat-chat serve exited early (${code}). Output: ${buf}`));
    });
  });
}

function rexCli(rexBin, serverEndpoint, args, env, allowFailure = false) {
  const fullArgs = serverEndpoint ? ["-S", serverEndpoint, ...args] : [...args];
  const res = spawnSync(rexBin, fullArgs, { env, encoding: "utf8" });
  if (!allowFailure && res.status !== 0) {
    throw new Error(
      `rex ${fullArgs.join(" ")} failed (${res.status}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`,
    );
  }
  return res;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function killAndWait(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      resolve();
    }, 3000);
    proc.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

function findBlockInView(node, blockId) {
  if (!node || typeof node !== "object") return false;
  if (node.id === blockId || node.block_id === blockId) return true;
  if (Array.isArray(node)) return node.some((item) => findBlockInView(item, blockId));
  return Object.values(node).some((val) => findBlockInView(val, blockId));
}

function countOccurrences(haystack, needle) {
  if (!haystack) return 0;
  return haystack.split(needle).length - 1;
}

function writeFakeElectronScript(fakeElectronPath, verifyLogPath, { stayAlive }) {
  fs.writeFileSync(
    fakeElectronPath,
    `#!/usr/bin/env node
import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const entry = process.argv[3];
if (!entry || !entry.endsWith(".cjs") || !fs.existsSync(entry)) {
  console.error("Invalid materialized pixel-app entry:", entry);
  process.exit(2);
}
const src = fs.readFileSync(entry, "utf8");
if (!src.includes("startPixelApp")) {
  console.error("Materialized pixel-app missing startPixelApp");
  process.exit(3);
}

const urlIdx = process.argv.indexOf("--url");
const bridgeUrl = urlIdx >= 0 ? process.argv[urlIdx + 1] : process.env.RAT_BRIDGE_URL;
if (!bridgeUrl) {
  console.error("Missing bridge URL");
  process.exit(4);
}

// Verify the CJS bundle executes startPixelApp() cleanly under Node + Electron version gate
Object.defineProperty(process.versions, "electron", { value: "35.0.0", configurable: true });
let createRootCalls = 0;
let renderedElement = null;
const Module = require("node:module");
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "@zenbu-labs/pixel") {
    return {
      createRoot: () => {
        createRootCalls += 1;
        return {
          info: {},
          render: (el) => {
            renderedElement = el;
          },
          stop: () => {},
        };
      },
      makeTheme: (x) => x,
      WebView: "WebView",
    };
  }
  if (request === "react" || request === "react/jsx-runtime" || request === "react/jsx-dev-runtime") {
    const jsx = (type, props) => ({ type, props });
    return {
      default: { createElement: jsx },
      createElement: jsx,
      jsx,
      jsxs: jsx,
      jsxDEV: jsx,
      Fragment: "Fragment",
    };
  }
  return origLoad.call(this, request, parent, isMain);
};
require(entry);

if (createRootCalls !== 1) {
  console.error("Expected startPixelApp to call createRoot once, got:", createRootCalls);
  process.exit(6);
}
if (!renderedElement || renderedElement.type !== "WebView") {
  console.error("Expected root.render(<WebView ... />), got:", renderedElement);
  process.exit(7);
}
if (typeof renderedElement.props?.src !== "string" || !renderedElement.props.src.startsWith(bridgeUrl)) {
  console.error("Expected WebView src to start with bridgeUrl", bridgeUrl, "got:", renderedElement.props?.src);
  process.exit(8);
}

const res = await fetch(bridgeUrl);
if (res.status !== 200) {
  console.error("Bridge returned status", res.status);
  process.exit(5);
}
fs.appendFileSync(
  ${JSON.stringify(verifyLogPath)},
  JSON.stringify({ ok: true, pid: process.pid, entry, src: renderedElement.props.src }) + "\\n",
);
if (${stayAlive ? "true" : "false"}) {
  await new Promise((resolve) => {
    const keepAlive = setInterval(() => {}, 60000);
    const done = () => {
      clearInterval(keepAlive);
      resolve();
    };
    process.on("SIGTERM", done);
    process.on("SIGINT", done);
  });
}
process.exit(0);
`,
    "utf8",
  );
  fs.chmodSync(fakeElectronPath, 0o755);
}

async function runShimSuite({ e2eRoot, isolatedRatChat, isolatedRexChat, ownerBin, acpAgent, python3Bin }) {
  const suiteRoot = path.join(e2eRoot, "shim-suite");
  const rexShimDir = path.join(suiteRoot, "rex-shim-bin");
  const stateDir = path.join(suiteRoot, "state");
  const xdgCache = path.join(suiteRoot, "xdg-cache");
  const xdgData = path.join(suiteRoot, "xdg-data");
  const focusLog = path.join(suiteRoot, "focus.log");
  const mirrorSendLog = path.join(suiteRoot, "mirror-send.log");
  const mirrorCapturePath = path.join(suiteRoot, "mirror-capture.txt");
  const screenshotsDir = path.join(suiteRoot, "screenshots");

  fs.mkdirSync(rexShimDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(xdgCache, { recursive: true });
  fs.mkdirSync(xdgData, { recursive: true });
  fs.mkdirSync(screenshotsDir, { recursive: true });

  const rexShim = path.join(rexShimDir, "rex");
  fs.writeFileSync(
    rexShim,
    `#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
if "whoami" in args:
    print(json.dumps({
        "endpoint": "unix://${path.join(suiteRoot, "rex.sock")}",
        "host_id": "e2e-host",
        "session_id": "session:e2e-1",
        "block_id": os.environ.get("REX_BLOCK", "block:e2e-1"),
    }))
    sys.exit(0)
if "focus" in args:
    with open(${JSON.stringify(focusLog)}, "a") as f:
        f.write(" ".join(args) + "\\n")
    sys.exit(0)
if "capture" in args:
    if os.path.exists(${JSON.stringify(mirrorCapturePath)}):
        sys.stdout.write(open(${JSON.stringify(mirrorCapturePath)}).read())
    sys.exit(0)
if "block.method" in args:
    body = json.loads(sys.stdin.read() or "{}")
    if body.get("method") == "title":
        print(json.dumps({"title": "Live TUI Session"}))
    elif body.get("method") == "program_status":
        print(json.dumps({"statuses": []}))
    else:
        print("{}")
    sys.exit(0)
if "block.event" in args:
    body = sys.stdin.read()
    with open(${JSON.stringify(mirrorSendLog)}, "a") as f:
        f.write("EVENT " + body + "\\n")
    print("{}")
    sys.exit(0)
if "send-key" in args:
    with open(${JSON.stringify(mirrorSendLog)}, "a") as f:
        f.write("KEY " + " ".join(args) + "\\n")
    sys.exit(0)
sys.exit(1)
`,
    "utf8",
  );
  fs.chmodSync(rexShim, 0o755);

  const testEnv = {
    ...process.env,
    PATH: `${rexShimDir}:${path.dirname(isolatedRexChat)}:${process.env.PATH || ""}`,
    XDG_CACHE_HOME: xdgCache,
    XDG_DATA_HOME: xdgData,
    TMPDIR: suiteRoot,
    REX_BLOCK: "block:e2e-floater-1",
  };
  delete testEnv.REX_SERVER;

  const fakePixelPkg = path.join(suiteRoot, "fake-pixel-pkg");
  fs.mkdirSync(path.join(fakePixelPkg, "dist"), { recursive: true });
  fs.mkdirSync(path.join(fakePixelPkg, "electron/dist"), { recursive: true });
  fs.writeFileSync(path.join(fakePixelPkg, "dist/bootstrap.js"), "// stub\n", "utf8");
  const fakeElectron = path.join(suiteRoot, "fake-electron.mjs");
  const shimVerifyLog = path.join(suiteRoot, "electron-verify.log");
  writeFakeElectronScript(fakeElectron, shimVerifyLog, { stayAlive: false });

  // --origin-block binding + owner detachment + UI + ?theme=catppuccin-mocha + focus original terminal
  let browser;
  let serveProc;
  let discovered;
  try {
    const newProc = spawn(
      isolatedRexChat,
      ["new", stateDir, "--owner", ownerBin, "--origin-block", "block:e2e-source-1", "--", python3Bin, acpAgent],
      {
        env: {
          ...testEnv,
          PIXEL_PACKAGE_DIR: fakePixelPkg,
          PIXEL_ELECTRON_APP: fakeElectron,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let newStderr = "";
    newProc.stderr.on("data", (d) => {
      newStderr += d.toString();
    });
    const newCode = await new Promise((resolve) => newProc.once("exit", resolve));
    assert.equal(newCode, 0, `rex-chat new failed (${newCode}): ${newStderr}`);
    assert(fs.existsSync(path.join(stateDir, "sock")), "Owner socket should exist after rex-chat new");

    discovered = JSON.parse(execFileSync(ownerBin, [stateDir, "discover"], { env: testEnv, encoding: "utf8" }));
    assert.equal(discovered.acp_session_id, "real-e2e-session");
    assert.equal(discovered.rex.block_id, "block:e2e-source-1");
    console.log("PASS (shim): --origin-block bound, standalone pixel-app.cjs materialized, owner detached & alive");

    serveProc = spawn(isolatedRexChat, ["serve", stateDir, "--owner", ownerBin, "--theme", "dark"], {
      env: testEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const bridge = await waitForBridgeJson(serveProc);
    const bridgeOrigin = new URL(bridge.url).origin;

    const { chromium } = loadPlaywright();
    const executablePath = findChromiumExecutable();
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
    const context = await browser.newContext({ viewport: { width: 960, height: 720 } });
    const page = await context.newPage();

    const consoleErrors = [];
    page.on("pageerror", (e) => consoleErrors.push(String(e)));
    page.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(m.text());
    });

    await page.goto(bridge.url, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("textarea", { timeout: 30000 });
    await page.waitForFunction(() => !document.body.innerText.includes("Connecting…"), null, { timeout: 30000 });

    const [focusRes] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith("/api/focus") && r.request().method() === "POST"),
      page.getByRole("button", { name: "Focus original terminal" }).click(),
    ]);
    assert.equal(focusRes.status(), 200);
    const focusTxt = fs.readFileSync(focusLog, "utf8");
    assert(focusTxt.includes("focus -s session:e2e-1 block:e2e-source-1"), `Unexpected focus log: ${focusTxt}`);

    const themePage = await context.newPage();
    await themePage.goto(`${bridgeOrigin}/?token=${bridge.token}&theme=catppuccin-mocha`, { waitUntil: "domcontentloaded" });
    await themePage.waitForSelector("textarea", { timeout: 30000 });
    const bgVal = await themePage.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--bg").trim());
    assert.equal(bgVal, "#1e1e2e");
    await themePage.screenshot({ path: path.join(screenshotsDir, "e2e-theme-catppuccin.png") });
    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join(" | ")}`);
    console.log("PASS (shim): Focus original terminal + ?theme=catppuccin-mocha");
  } finally {
    await browser?.close().catch(() => {});
    await killAndWait(serveProc);
    try {
      execFileSync("pkill", ["-f", `${stateDir} create`], { stdio: "ignore" });
    } catch {
      // ignore
    }
  }

  // Exact --session-id attach E2E
  const attachStateDir = path.join(suiteRoot, "state-attach");
  const attachProc = spawn(
    isolatedRexChat,
    [
      "new",
      attachStateDir,
      "--owner",
      ownerBin,
      "--session-id",
      discovered.acp_session_id,
      "--origin-block",
      "block:e2e-source-2",
      "--",
      python3Bin,
      acpAgent,
    ],
    {
      env: {
        ...testEnv,
        REX_BLOCK: "block:e2e-floater-3",
        PIXEL_PACKAGE_DIR: fakePixelPkg,
        PIXEL_ELECTRON_APP: fakeElectron,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let attachStderr = "";
  attachProc.stderr.on("data", (d) => {
    attachStderr += d.toString();
  });
  try {
    const attachCode = await new Promise((resolve) => attachProc.once("exit", resolve));
    assert.equal(attachCode, 0, `rex-chat new --session-id failed (${attachCode}): ${attachStderr}`);
    const attachDiscover = JSON.parse(
      execFileSync(ownerBin, [attachStateDir, "discover"], { env: testEnv, encoding: "utf8" }),
    );
    assert.equal(attachDiscover.acp_session_id, discovered.acp_session_id);
    assert.equal(attachDiscover.rex.block_id, "block:e2e-source-2");
    console.log("PASS attach: --session-id attaches to exact ACP session ID");
  } finally {
    try {
      execFileSync("pkill", ["-f", `${attachStateDir} attach`], { stdio: "ignore" });
    } catch {
      // ignore
    }
  }

  // Minimal launchd PATH (/usr/bin:/bin:/usr/sbin:/sbin) + #!/usr/bin/env node wrapper E2E
  const minHome = path.join(suiteRoot, "min-home");
  const minLocalBin = path.join(minHome, ".local/bin");
  fs.mkdirSync(minLocalBin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(minLocalBin, "node"));
  fs.symlinkSync(rexShim, path.join(minLocalBin, "rex"));

  const nodeAcpWrapper = path.join(suiteRoot, "node-acp-wrapper.mjs");
  fs.writeFileSync(
    nodeAcpWrapper,
    `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
const res = spawnSync(${JSON.stringify(python3Bin)}, [${JSON.stringify(acpAgent)}], { stdio: "inherit" });
process.exit(res.status ?? 1);
`,
    "utf8",
  );
  fs.chmodSync(nodeAcpWrapper, 0o755);

  const minPathStateDir = path.join(suiteRoot, "state-minpath");
  const minPathEnv = {
    HOME: minHome,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    XDG_CACHE_HOME: xdgCache,
    XDG_DATA_HOME: xdgData,
    TMPDIR: suiteRoot,
    REX_BLOCK: "block:e2e-floater-4",
    PIXEL_PACKAGE_DIR: fakePixelPkg,
    PIXEL_ELECTRON_APP: fakeElectron,
  };
  const minPathProc = spawn(
    isolatedRexChat,
    ["new", minPathStateDir, "--owner", ownerBin, "--origin-block", "block:e2e-source-3", "--", nodeAcpWrapper],
    { env: minPathEnv, stdio: ["ignore", "pipe", "pipe"] },
  );
  let minPathStderr = "";
  minPathProc.stderr.on("data", (d) => {
    minPathStderr += d.toString();
  });
  try {
    const minPathCode = await new Promise((resolve) => minPathProc.once("exit", resolve));
    assert.equal(minPathCode, 0, `minimal-PATH rex-chat new failed (${minPathCode}): ${minPathStderr}`);
    const minDiscover = JSON.parse(
      execFileSync(ownerBin, [minPathStateDir, "discover"], { env: minPathEnv, encoding: "utf8" }),
    );
    assert.equal(minDiscover.acp_session_id, "real-e2e-session");
    console.log("PASS min-PATH: #!/usr/bin/env node ACP adapter works under /usr/bin:/bin:/usr/sbin:/sbin");
  } finally {
    try {
      execFileSync("pkill", ["-f", `${minPathStateDir} create`], { stdio: "ignore" });
    } catch {
      // ignore
    }
  }

  // Live TUI Mirror Playwright Browser E2E (Rex-native capture + bidirectional send + live SSE sync)
  fs.writeFileSync(
    mirrorCapturePath,
    "❯ EXISTING_TUI_PROMPT\nEXISTING_TUI_REPLY\n",
    "utf8",
  );

  const mirrorProc = spawn(
    isolatedRexChat,
    ["mirror", "--session", "session:e2e-1", "--block", "block:e2e-tui-1", "--agent", "agy", "--cwd", "/tmp/e2e-tui", "--serve-only"],
    { env: testEnv, stdio: ["ignore", "pipe", "pipe"] },
  );
  let mirrorBrowser;
  try {
    const mirrorBridge = await waitForBridgeJson(mirrorProc);
    const { chromium } = loadPlaywright();
    mirrorBrowser = await chromium.launch({
      executablePath: findChromiumExecutable(),
      headless: true,
    });
    const context = await mirrorBrowser.newContext({ viewport: { width: 960, height: 700 } });
    const page = await context.newPage();
    await page.goto(mirrorBridge.url, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () =>
        document.body.innerText.includes("EXISTING_TUI_PROMPT") &&
        document.body.innerText.includes("EXISTING_TUI_REPLY"),
      null,
      { timeout: 30000 },
    );

    const textarea = page.locator("textarea");
    await textarea.fill("FROM_REX_CHAT_UI");
    await textarea.press("Enter");
    let sendLogTxt = "";
    for (let i = 0; i < 100; i += 1) {
      if (fs.existsSync(mirrorSendLog)) {
        sendLogTxt = fs.readFileSync(mirrorSendLog, "utf8");
        if (
          sendLogTxt.includes("FROM_REX_CHAT_UI") &&
          sendLogTxt.includes("send-key -s session:e2e-1 -b block:e2e-tui-1 enter")
        ) {
          break;
        }
      }
      await sleep(50);
    }
    assert(sendLogTxt.includes("FROM_REX_CHAT_UI"), `Expected paste in mirror-send.log: ${sendLogTxt}`);
    assert(sendLogTxt.includes("send-key -s session:e2e-1 -b block:e2e-tui-1 enter"), `Expected enter key in mirror-send.log: ${sendLogTxt}`);

    // Simulate TUI responding and verify live SSE sync in browser without reload
    fs.writeFileSync(
      mirrorCapturePath,
      "❯ EXISTING_TUI_PROMPT\nEXISTING_TUI_REPLY\n❯ FROM_REX_CHAT_UI\nLIVE_TUI_SYNC_REPLY\n",
      "utf8",
    );
    await page.waitForFunction(
      () => document.body.innerText.includes("LIVE_TUI_SYNC_REPLY"),
      null,
      { timeout: 30000 },
    );
    console.log("PASS mirror: Live TUI Mirror renders existing history, sends to TUI, and streams live replies over SSE");
  } finally {
    await mirrorBrowser?.close().catch(() => {});
    await killAndWait(mirrorProc);
  }
}

async function runRealRexSuite({ repoRoot, e2eRoot, isolatedRatChat, isolatedRexChat, ownerBin, acpAgent, rexBin, python3Bin }) {
  const suiteRoot = path.join(e2eRoot, "real-rex-suite");
  const stateDir = path.join(suiteRoot, "state");
  const rexStateDir = path.join(suiteRoot, "rex-state");
  const xdgCache = path.join(suiteRoot, "xdg-cache");
  const xdgData = path.join(suiteRoot, "xdg-data");
  const auditLog = path.join(suiteRoot, "acp-audit.log");
  const electronVerifyLog = path.join(suiteRoot, "electron-verify.log");
  const screenshotsDir = process.env.RAT_E2E_SCREENSHOTS || path.join(e2eRoot, "screenshots");

  fs.mkdirSync(suiteRoot, { recursive: true });
  fs.mkdirSync(rexStateDir, { recursive: true });
  fs.mkdirSync(xdgCache, { recursive: true });
  fs.mkdirSync(xdgData, { recursive: true });
  fs.mkdirSync(screenshotsDir, { recursive: true });

  // R2 (#65) + R3 (#66): Fake Electron binary that executes startPixelApp() with WebView + bridgeUrl
  const fakePixelPkg = path.join(suiteRoot, "fake-pixel-pkg");
  fs.mkdirSync(path.join(fakePixelPkg, "dist"), { recursive: true });
  fs.mkdirSync(path.join(fakePixelPkg, "electron/dist"), { recursive: true });
  fs.writeFileSync(path.join(fakePixelPkg, "dist/bootstrap.js"), "// stub\n", "utf8");
  const fakeElectron = path.join(suiteRoot, "fake-electron.mjs");
  writeFakeElectronScript(fakeElectron, electronVerifyLog, { stayAlive: true });

  // Disposable Rex 1.0.1 server setup:
  // If no live Rex server exists (CI), run on the default socket with REX_SERVER completely unset!
  // If a live Rex server already owns the default socket (dev machine), isolate on a dedicated unix:// socket.
  const probeEnv = { ...process.env };
  delete probeEnv.REX_SERVER;
  const existingDefault = spawnSync(rexBin, ["server", "status", "--autostart=false"], {
    env: probeEnv,
    encoding: "utf8",
  });
  const defaultOccupied = existingDefault.status === 0;
  const serverEndpoint = defaultOccupied ? `unix://${path.join(suiteRoot, "rex.sock")}` : null;

  const initLuaPath = path.join(suiteRoot, "init.lua");
  fs.writeFileSync(
    initLuaPath,
    `package.path = ${JSON.stringify(path.join(repoRoot, "rex/?.lua"))} .. ";" .. ${JSON.stringify(path.join(repoRoot, "rex/?/init.lua"))} .. ";" .. package.path
local mod = require("rat")
mod.setup({
  renderer = "pixel",
  bin = ${JSON.stringify(isolatedRexChat)},
  owner = ${JSON.stringify(ownerBin)},
  agent = { ${JSON.stringify(python3Bin)}, ${JSON.stringify(acpAgent)}, "--audit", ${JSON.stringify(auditLog)} },
})
`,
    "utf8",
  );

  const rexEnv = {
    ...process.env,
    PATH: `${path.dirname(isolatedRexChat)}:${process.env.PATH || ""}`,
    XDG_CACHE_HOME: xdgCache,
    XDG_DATA_HOME: xdgData,
    XDG_STATE_HOME: xdgData,
    TMPDIR: suiteRoot,
    PIXEL_PACKAGE_DIR: fakePixelPkg,
    PIXEL_ELECTRON_APP: fakeElectron,
  };
  if (serverEndpoint) {
    // Only needed when running a non-default --listen socket so rex CLI inside blocks targets it
    rexEnv.REX_SERVER = serverEndpoint;
  } else {
    delete rexEnv.REX_SERVER; // H2 / R1 (#64): prove real Rex pane works with REX_SERVER unset!
  }

  const rexServerArgs = [
    "server",
    "run",
    "--state-dir",
    rexStateDir,
    "--restore=false",
    "--config",
    initLuaPath,
  ];
  if (serverEndpoint) {
    rexServerArgs.push("--listen", serverEndpoint);
  }

  const rexServerLog = path.join(suiteRoot, "rex-server.log");
  const rexServerOut = fs.openSync(rexServerLog, "w+");
  const rexServerProc = spawn(rexBin, rexServerArgs, {
    env: rexEnv,
    stdio: ["ignore", rexServerOut, rexServerOut],
  });

  let spawnedElectronPid = null;

  const cleanupServer = async () => {
    if (spawnedElectronPid) {
      try {
        process.kill(spawnedElectronPid, "SIGTERM");
      } catch {
        // already exited
      }
    }
    if (fs.existsSync(electronVerifyLog)) {
      for (const line of fs.readFileSync(electronVerifyLog, "utf8").split("\n").filter(Boolean)) {
        try {
          const info = JSON.parse(line);
          if (info.pid) process.kill(info.pid, "SIGTERM");
        } catch {
          // ignore already exited or malformed
        }
      }
    }
    for (const pattern of [fakeElectron, stateDir]) {
      try {
        execFileSync("pkill", ["-f", pattern], { stdio: "ignore" });
      } catch {
        // ignore
      }
    }
    await killAndWait(rexServerProc);
    fs.closeSync(rexServerOut);
  };

  try {
    // Wait for disposable Rex server to become ready
    let serverReady = false;
    for (let i = 0; i < 40; i += 1) {
      const st = rexCli(rexBin, serverEndpoint, ["server", "status", "--autostart=false"], rexEnv, true);
      if (st.status === 0) {
        serverReady = true;
        break;
      }
      await sleep(250);
    }
    assert(serverReady, `Disposable Rex server failed to start:\n${fs.readFileSync(rexServerLog, "utf8")}`);

    // H1: Plugin loads cleanly & exposes rex_chat, rex_chat_new, rex_chat_open
    const cfgRes = rexCli(rexBin, serverEndpoint, ["config", "check", initLuaPath, "--json"], rexEnv);
    const cfgJson = JSON.parse(cfgRes.stdout);
    const cfgErrors = (cfgJson.diagnostics || []).filter((d) => d.severity === "error");
    assert.deepEqual(cfgErrors, [], `rex config check errors: ${JSON.stringify(cfgErrors)}`);
    const actionsOut = rexCli(rexBin, serverEndpoint, ["actions", "--autostart=false"], rexEnv).stdout;
    for (const actionName of ["rex_chat", "rex_chat_new", "rex_chat_open"]) {
      assert(actionsOut.includes(actionName), `rex actions missing ${actionName}`);
    }
    console.log("PASS H1: Plugin loaded in real Rex 1.0.1 and exposed rex_chat, rex_chat_new, rex_chat_open");

    // Create a real Rex session and pane
    const sessJson = JSON.parse(
      rexCli(rexBin, serverEndpoint, ["new", "qa-e2e", "--json", "--", "/bin/sh", "-c", "sleep 600"], rexEnv).stdout,
    );
    const sessionId = sessJson.session_id;
    const baseBlockId = sessJson.initial_windows[0].block_ids[0];

    // Verify Rex pane environment has REX_BLOCK (and no REX_SERVER on default socket)
    const envBlock = JSON.parse(
      rexCli(rexBin, serverEndpoint, ["run", "-s", sessionId, "--keep-open", "--json", "--", "/usr/bin/env"], rexEnv).stdout,
    ).block_ids[0];
    let envCapture = "";
    for (let i = 0; i < 25; i += 1) {
      envCapture = rexCli(rexBin, serverEndpoint, ["capture", "-b", envBlock], rexEnv, true).stdout;
      if (envCapture.includes("REX_BLOCK=")) break;
      await sleep(200);
    }
    assert(envCapture.includes("REX_BLOCK="), `Expected REX_BLOCK in Rex pane env:\n${envCapture}`);
    if (!serverEndpoint) {
      assert(!envCapture.includes("REX_SERVER="), `Expected REX_SERVER unset in default Rex pane:\n${envCapture}`);
    }

    // H2 & R1 (#64) & R2 (#65) & R3 (#66): Invoke rex_chat_new from real Rex pane
    const launchRes = rexCli(
      rexBin,
      serverEndpoint,
      ["do", "rex_chat_new", "-s", sessionId, "-b", baseBlockId, `state=${stateDir}`, "--json"],
      rexEnv,
    );
    const launchJson = JSON.parse(launchRes.stdout);
    const chatBlockId = launchJson.block_ids[0];
    assert(chatBlockId, `rex_chat_new did not return block_ids: ${launchRes.stdout}`);

    // Wait for owner socket, ACP audit log (initialize + session/new), and PixelGUI harness verification
    let ownerReady = false;
    for (let i = 0; i < 160; i += 1) {
      if (fs.existsSync(path.join(stateDir, "sock")) && fs.existsSync(electronVerifyLog)) {
        const disc = spawnSync(ownerBin, [stateDir, "discover"], { env: rexEnv, encoding: "utf8" });
        if (disc.status === 0) {
          ownerReady = true;
          break;
        }
      }
      await sleep(250);
    }
    if (!ownerReady) {
      const chatCapture = rexCli(rexBin, serverEndpoint, ["capture", "-b", chatBlockId], rexEnv, true).stdout;
      const stateFiles = fs.existsSync(stateDir) ? fs.readdirSync(stateDir).join(",") : "missing";
      const ownerErr = fs.existsSync(path.join(stateDir, "owner.stderr.log"))
        ? fs.readFileSync(path.join(stateDir, "owner.stderr.log"), "utf8")
        : "";
      const pixelErr = fs.existsSync(path.join(xdgData, "pixel/logs/rat-chat.stderr.log"))
        ? fs.readFileSync(path.join(xdgData, "pixel/logs/rat-chat.stderr.log"), "utf8")
        : "";
      const acpLog = fs.existsSync(auditLog) ? fs.readFileSync(auditLog, "utf8") : "missing";
      throw new Error(
        `rex_chat_new owner/UI not ready.\nCapture: ${chatCapture}\nState files: ${stateFiles}\nOwner stderr: ${ownerErr}\nPixel stderr: ${pixelErr}\nACP log: ${acpLog}`,
      );
    }

    const auditLines = fs.readFileSync(auditLog, "utf8").trim().split("\n");
    assert(auditLines.includes("initialize"), `ACP audit missing initialize: ${auditLines}`);
    assert(auditLines.includes("session/new"), `ACP audit missing session/new: ${auditLines}`);

    const viewAfterLaunch = JSON.parse(
      rexCli(
        rexBin,
        serverEndpoint,
        ["api", "call", "session.view", JSON.stringify({ session_id: sessionId })],
        rexEnv,
      ).stdout,
    );
    assert(findBlockInView(viewAfterLaunch, chatBlockId), "Chat layer block must stay open (not flash closed)");

    const electronVerifyLines = fs.readFileSync(electronVerifyLog, "utf8").trim().split("\n");
    const verifyInfo = JSON.parse(electronVerifyLines[electronVerifyLines.length - 1]);
    assert.equal(verifyInfo.ok, true, "pixel-app.cjs must run startPixelApp() and render <WebView>");
    assert(verifyInfo.src.startsWith("http://127.0.0.1:"), `Unexpected WebView src: ${verifyInfo.src}`);
    spawnedElectronPid = verifyInfo.pid;
    assert(Number.isInteger(spawnedElectronPid) && spawnedElectronPid > 0, "Expected live Pixel host pid");
    process.kill(spawnedElectronPid, 0); // Throws if fakeElectron crashed/exited prematurely

    const cachedEntries = fs
      .readdirSync(path.join(xdgCache, "rex-chat"))
      .filter((f) => f.startsWith("pixel-app-") && f.endsWith(".cjs"));
    assert(cachedEntries.length >= 1, "Standalone rex-chat must materialize pixel-app-*.cjs in XDG_CACHE_HOME");

    // Verify failure path shows an actionable error, not silence
    const badNew = rexCli(
      rexBin,
      serverEndpoint,
      ["do", "rex_chat_new", "-s", sessionId, "-b", baseBlockId, "state=relative/path"],
      rexEnv,
      true,
    );
    assert(badNew.status !== 0 && badNew.stderr.includes("Set state to an absolute path"), badNew.stderr);
    console.log("PASS H2 R1(#64) R2(#65) R3(#66): Real Rex pane rex_chat_new, owner, ACP initialize+session/new, live pixel-app.cjs");

    // H3, H4, H5, H7, R6 (#69), Focus original terminal: Drive real bridge + UI in headless Playwright
    const serveProc = spawn(isolatedRexChat, ["serve", stateDir, "--owner", ownerBin, "--theme", "dark"], {
      env: rexEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let browser;
    try {
      const bridge = await waitForBridgeJson(serveProc);
      const bridgeOrigin = new URL(bridge.url).origin;
      // R6 (#69) HTTP-level check
      const rootRes = await fetch(bridge.url);
      assert.equal(rootRes.status, 200);
      const cookieVal = (rootRes.headers.get("set-cookie") || "").match(/rat_panel=([^;]+)/)?.[1];
      assert.equal(cookieVal, bridge.token);
      const cookieHdr = `rat_panel=${cookieVal}`;
      assert.equal((await fetch(`${bridgeOrigin}/api/state`, { headers: { Cookie: cookieHdr } })).status, 403);
      assert.equal((await fetch(`${bridgeOrigin}/api/state`, { headers: { Cookie: cookieHdr, "X-Rat-Panel": "1" } })).status, 200);
      const sseCtrl = new AbortController();
      assert.equal((await fetch(`${bridgeOrigin}/api/events`, { headers: { Cookie: cookieHdr }, signal: sseCtrl.signal })).status, 200);
      sseCtrl.abort();
      assert.equal((await fetch(`${bridgeOrigin}/favicon.ico`)).status, 204);

      const { chromium } = loadPlaywright();
      const executablePath = findChromiumExecutable();
      browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
      const context = await browser.newContext({ viewport: { width: 960, height: 720 } });
      const page = await context.newPage();

      const consoleErrors = [];
      page.on("pageerror", (e) => consoleErrors.push(String(e)));
      page.on("console", (m) => {
        if (m.type() === "error") consoleErrors.push(m.text());
      });

      await page.goto(bridge.url, { waitUntil: "domcontentloaded" });
      await page.waitForSelector("textarea", { timeout: 30000 });
      await page.waitForFunction(() => !document.body.innerText.includes("Connecting…"), null, { timeout: 30000 });
      assert.equal(await page.evaluate(() => document.documentElement.classList.contains("dark")), true);

      // H3: Send message + stream reply
      const textarea = page.locator("textarea");
      await textarea.fill("Hello real ACP");
      await textarea.press("Enter");
      await page.waitForFunction(
        () => document.body.innerText.includes("ECHO_START: Hello real ACP") && document.body.innerText.includes("Turn complete"),
        null,
        { timeout: 30000 },
      );
      await page.screenshot({ path: path.join(screenshotsDir, "e2e-01-send-stream.png") });
      console.log("PASS H3: Send + Streaming");

      // H7 & R6 (#69): Reload stays authenticated and replays history
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => document.body.innerText.includes("ECHO_START: Hello real ACP"), null, { timeout: 30000 });
      await page.screenshot({ path: path.join(screenshotsDir, "e2e-02-reload.png") });
      console.log("PASS H7 R6(#69): Reload stays authenticated and replays history");

      // H4: Tool permission Approve & Deny
      // #156: hold each reply to the click until the stream has moved on while the
      // turn is still running. The page must not fall back to the older reply.
      await page.route("**/api/permission", async (route) => {
        const response = await route.fetch();
        await sleep(800);
        await route.fulfill({ response });
      });
      await textarea.fill("PERMISSION_APPROVE PACED");
      await textarea.press("Enter");
      const allowBtn = page.getByRole("button", { name: "Allow once" }).first();
      await allowBtn.waitFor({ state: "visible", timeout: 30000 });
      await allowBtn.click();
      await page.waitForFunction(
        () => document.body.innerText.includes("APPROVED_TOOL_OK") && document.body.innerText.includes("Turn complete"),
        null,
        { timeout: 30000 },
      );

      await textarea.fill("PERMISSION_DENY PACED");
      await textarea.press("Enter");
      const rejectBtn = page.getByRole("button", { name: "Reject once" }).first();
      await rejectBtn.waitFor({ state: "visible", timeout: 30000 });
      await rejectBtn.click();
      await page.waitForFunction(
        () => document.body.innerText.includes("DENIED_TOOL_OK") && document.body.innerText.includes("Turn complete"),
        null,
        { timeout: 30000 },
      );
      await page.screenshot({ path: path.join(screenshotsDir, "e2e-03-permissions.png") });
      console.log("PASS H4: Tool permission Approve & Deny");

      // H5: Stop active turn & verify input remains usable
      await textarea.fill("SLOW_STREAM");
      await textarea.press("Enter");
      const stopBtn = page.getByRole("button", { name: /stop/i });
      await stopBtn.waitFor({ state: "visible", timeout: 30000 });
      await page.waitForFunction(() => document.body.innerText.includes("STREAM_CHUNK_"), null, { timeout: 30000 });
      await stopBtn.click();
      await page.waitForFunction(() => document.body.innerText.includes("Stopped"), null, { timeout: 30000 });
      await textarea.fill("AFTER_STOP_OK");
      await textarea.press("Enter");
      await page.waitForFunction(
        () => document.body.innerText.includes("ECHO_START: AFTER_STOP_OK") && document.body.innerText.includes("Turn complete"),
        null,
        { timeout: 30000 },
      );
      await page.screenshot({ path: path.join(screenshotsDir, "e2e-04-stop-recover.png") });
      console.log("PASS H5: Stop active turn & composer recovery");

      // Focus original terminal against real disposable Rex server
      const [focusRes] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/api/focus") && r.request().method() === "POST"),
        page.getByRole("button", { name: "Focus original terminal" }).click(),
      ]);
      assert.equal(focusRes.status(), 200, "Focus original terminal failed against real Rex server");
      console.log("PASS: Focus original terminal against real Rex server");

      assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join(" | ")}`);
    } finally {
      await browser?.close().catch(() => {});
      await killAndWait(serveProc);
    }

    // H6 & R4 (#67): Close the Rex chat block and confirm rat-rex-owner stays alive!
    rexCli(rexBin, serverEndpoint, ["block", "close", chatBlockId], rexEnv, true);
    if (spawnedElectronPid) {
      try {
        process.kill(spawnedElectronPid, "SIGTERM");
      } catch {
        // ignore
      }
      spawnedElectronPid = null;
    }
    await sleep(500);
    const stillAlive = spawnSync(ownerBin, [stateDir, "discover"], { env: rexEnv, encoding: "utf8" });
    assert.equal(stillAlive.status, 0, `R4 (#67): owner must stay alive after chat block closes:\n${stillAlive.stderr}`);
    console.log("PASS R4(#67): Closing chat leaves rat-rex-owner running");

    // H6 & R5 (#68): Kill rat-rex-owner leaving stale sock, prove sock is dead, then reopen via rex_chat AND serve.
    // Only SIGKILL leaves one: the owner removes its socket on signals it can handle.
    try {
      execFileSync("pkill", ["-KILL", "-f", `${stateDir} create`], { stdio: "ignore" });
    } catch {
      // ignore
    }
    await sleep(400);
    assert(fs.existsSync(path.join(stateDir, "launch.json")), "launch.json must exist for resume");
    assert(fs.existsSync(path.join(stateDir, "sock")), "R5 (#68): stale sock must exist before resume");
    const preResumeDiscover = spawnSync(ownerBin, [stateDir, "discover"], { env: rexEnv, encoding: "utf8" });
    assert(
      preResumeDiscover.status !== 0,
      "R5 (#68): owner discover must fail on stale socket before rex_chat auto-resumes",
    );
    const resumeCountBefore = countOccurrences(fs.readFileSync(auditLog, "utf8"), "session/resume");

    const reopenRes = rexCli(
      rexBin,
      serverEndpoint,
      ["do", "rex_chat", "-s", sessionId, "-b", baseBlockId, `state=${stateDir}`, "--json"],
      rexEnv,
    );
    const reopenBlockId = JSON.parse(reopenRes.stdout).block_ids[0];
    let resumedViaRex = false;
    for (let i = 0; i < 40; i += 1) {
      const disc = spawnSync(ownerBin, [stateDir, "discover"], { env: rexEnv, encoding: "utf8" });
      if (disc.status === 0) {
        resumedViaRex = true;
        break;
      }
      await sleep(250);
    }
    if (!resumedViaRex) {
      const cap = rexCli(rexBin, serverEndpoint, ["capture", "-b", reopenBlockId], rexEnv, true).stdout;
      throw new Error(`R5 (#68): rex_chat failed to resume stale socket:\n${cap}`);
    }
    const resumeCountAfter = countOccurrences(fs.readFileSync(auditLog, "utf8"), "session/resume");
    assert(
      resumeCountAfter > resumeCountBefore,
      `ACP audit session/resume count did not increase (${resumeCountBefore} -> ${resumeCountAfter})`,
    );

    const resumedServe = spawn(isolatedRexChat, ["serve", stateDir, "--owner", ownerBin], {
      env: rexEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const resumedBridge = await waitForBridgeJson(resumedServe);
      const resumedOrigin = new URL(resumedBridge.url).origin;
      const stateRes = await fetch(`${resumedOrigin}/api/state`, {
        headers: { "X-Rat-Token": resumedBridge.token, "X-Rat-Panel": "1" },
      });
      assert.equal(stateRes.status, 200);
      const snap = await stateRes.json();
      assert(
        snap.history.some((t) => t.reply.includes("APPROVED_TOOL_OK")),
        "H6/R5: Reopened session must replay earlier history",
      );
      console.log("PASS H6 R5(#68): Stale socket auto-resumed via rex_chat and replayed history");
    } finally {
      await killAndWait(resumedServe);
      rexCli(rexBin, serverEndpoint, ["block", "close", reopenBlockId], rexEnv, true);
      for (const pattern of [fakeElectron, `${stateDir} resume`]) {
        try {
          execFileSync("pkill", ["-f", pattern], { stdio: "ignore" });
        } catch {
          // ignore
        }
      }
    }

    // H8 & R7 (#70): rat-chat setup with TMPDIR=/tmp across filesystems
    if (process.env.RAT_E2E_SKIP_SETUP !== "1") {
      const setupXdg = path.join(suiteRoot, "setup-xdg");
      fs.mkdirSync(setupXdg, { recursive: true });
      const setupRes = spawnSync(isolatedRatChat, ["setup"], {
        env: { ...process.env, XDG_DATA_HOME: setupXdg, TMPDIR: "/tmp" },
        encoding: "utf8",
      });
      assert.equal(
        setupRes.status,
        0,
        `R7 (#70): rat-chat setup failed with TMPDIR=/tmp:\n${setupRes.stdout}\n${setupRes.stderr}`,
      );
      assert(setupRes.stdout.includes("PixelGUI runtime is ready."), "Missing setup ready message");
      console.log("PASS H8 R7(#70): rat-chat setup succeeded with TMPDIR=/tmp");
    }

    // R8 (#71): docs/PIXEL_CHAT.md build commands and action names
    const pixelDoc = fs.readFileSync(path.join(repoRoot, "docs/PIXEL_CHAT.md"), "utf8");
    assert(!pixelDoc.includes("bun --cwd"), "docs/PIXEL_CHAT.md must not use broken `bun --cwd` syntax anywhere");
    for (const staleAction of ["rat_open_chat", "rat_pane_new", "rat_pane_open"]) {
      assert(!pixelDoc.includes(staleAction), `docs/PIXEL_CHAT.md must not contain stale action ${staleAction}`);
    }
    const buildSectionMatch = pixelDoc.match(/(?:^|\n)## Building\b[^\n]*\n([\s\S]*?)(?=\n## |$)/);
    const buildSection = buildSectionMatch?.[1] ?? "";
    assert(buildSection.length > 0, "Missing 'Building' section in docs/PIXEL_CHAT.md");
    const buildMatch = buildSection.match(/```sh\n([\s\S]*?)```/);
    assert(buildMatch, "Missing shell block in Building section of docs/PIXEL_CHAT.md");
    const docCmds = buildMatch[1]
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("bun "));
    assert(docCmds.length >= 4, `Expected bun build commands in docs/PIXEL_CHAT.md, got: ${docCmds}`);
    for (const cmdLine of docCmds) {
      const parts = cmdLine.split(/\s+/);
      const run = spawnSync(parts[0], parts.slice(1), { cwd: repoRoot, env: rexEnv, encoding: "utf8" });
      assert.equal(run.status, 0, `R8 (#71): documented command failed: ${cmdLine}\n${run.stderr}`);
    }
    for (const expectedAction of ["rex_chat", "rex_chat_new", "rex_chat_open"]) {
      assert(pixelDoc.includes(`\`${expectedAction}\``), `docs/PIXEL_CHAT.md missing action ${expectedAction}`);
    }
    console.log("PASS R8(#71): docs/PIXEL_CHAT.md build commands and action names verified");

    // H9 & R9 (#72): Python presenters on Linux in a real PTY
    if (process.platform === "linux") {
      const out = execFileSync(
        python3Bin,
        [
          "-c",
          `import pty, os, subprocess
for script, extra, expected_err in [
    (${JSON.stringify(path.join(repoRoot, "experiments/kittybrowser/rex_chat.py"))}, ["open", "/nonexistent-state"], "Rat: Rex did not confirm the current block."),
    (${JSON.stringify(path.join(repoRoot, "experiments/kittybrowser/html_chat.py"))}, ["--kb", "/bin/true", "--chrome", "/bin/true", "open", "/nonexistent-state"], "Rat HTML: Rex did not confirm the current block."),
]:
    master, slave = pty.openpty()
    env = {**os.environ, "REX_BLOCK": "block:e2e-1"}
    env.pop("REX_SERVER", None)
    res = subprocess.run(["python3", script, *extra], stdin=slave, stdout=slave, stderr=subprocess.PIPE, text=True, env=env)
    os.close(slave); os.close(master)
    assert res.returncode == 1, f"{script} expected exit 1, got {res.returncode}: {res.stderr}"
    assert "macOS" not in res.stderr, f"{script}: {res.stderr}"
    assert "Traceback" not in res.stderr and "SyntaxError" not in res.stderr, f"{script}: {res.stderr}"
    assert expected_err in res.stderr, f"{script} missing expected error {expected_err!r}: {res.stderr}"
print("LINUX_PRESENTERS_OK")`,
        ],
        { env: rexEnv, encoding: "utf8" },
      );
      assert(out.includes("LINUX_PRESENTERS_OK"));
      console.log("PASS H9 R9(#72): Linux enabled in rex_chat.py and html_chat.py presenters");
    }

    console.log("ALL REAL E2E CHECKS (H1-H9, R1-R9) PASSED");
  } finally {
    await cleanupServer();
  }
}

async function main() {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
  const ratChatDist = path.join(repoRoot, "packages/rat-chat/dist/rat-chat");
  const ownerBin = path.join(repoRoot, "rust/rat-core/target/release/rat-rex-owner");
  const acpAgent = path.join(repoRoot, "packages/rat-chat/test/fixtures/real-acp-agent.py");

  assert(fs.existsSync(ratChatDist), `Missing built rat-chat binary: ${ratChatDist}`);
  assert(fs.existsSync(ownerBin), `Missing built rat-rex-owner binary: ${ownerBin}`);

  const rexBin = execFileSync("which", ["rex"], { encoding: "utf8" }).trim();
  const python3Bin = execFileSync("which", ["python3"], { encoding: "utf8" }).trim();
  assert(path.isAbsolute(rexBin), "rex binary must be on PATH");

  const cacheHome = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  const e2eRoot = process.env.RAT_E2E_DIR || path.join(cacheHome, "rex-chat-e2e-real");
  try {
    execFileSync("pkill", ["-f", e2eRoot], { stdio: "ignore" });
  } catch {
    // ignore if none running
  }
  fs.rmSync(e2eRoot, { recursive: true, force: true });
  fs.mkdirSync(e2eRoot, { recursive: true });

  // R3 (#66): Copy ONLY the compiled rat-chat binary (no pixel-app.cjs alongside it) and symlink rex-chat
  const isolatedBin = path.join(e2eRoot, "isolated-bin");
  fs.mkdirSync(isolatedBin, { recursive: true });
  const isolatedRatChat = path.join(isolatedBin, "rat-chat");
  const isolatedRexChat = path.join(isolatedBin, "rex-chat");
  fs.copyFileSync(ratChatDist, isolatedRatChat);
  fs.chmodSync(isolatedRatChat, 0o755);
  fs.symlinkSync("rat-chat", isolatedRexChat);

  await runShimSuite({ e2eRoot, isolatedRatChat, isolatedRexChat, ownerBin, acpAgent, python3Bin });
  await runRealRexSuite({ repoRoot, e2eRoot, isolatedRatChat, isolatedRexChat, ownerBin, acpAgent, rexBin, python3Bin });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
