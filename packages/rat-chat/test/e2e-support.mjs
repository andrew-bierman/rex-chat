import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);

/** Finds Playwright as a dependency, on NODE_PATH, or in any mise install. */
export function loadPlaywright() {
  const candidates = ["playwright"];
  for (const dir of (process.env.NODE_PATH ?? "").split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(dir, "playwright"));
  }
  const mise = path.join(os.homedir(), ".local/share/mise/installs/playwright");
  if (fs.existsSync(mise)) {
    for (const version of fs.readdirSync(mise).sort().reverse()) {
      candidates.push(path.join(mise, version, "node_modules/playwright"));
    }
  }
  for (const mod of candidates) {
    try {
      return require(mod);
    } catch {
      // try next
    }
  }
  throw new Error("Playwright not found. Install playwright before running the browser E2E tests.");
}

export function findChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const msCache = path.join(os.homedir(), ".cache/ms-playwright");
  if (fs.existsSync(msCache)) {
    const dirs = fs.readdirSync(msCache).filter((d) => d.startsWith("chromium-")).sort().reverse();
    for (const d of dirs) {
      const linuxBin = path.join(msCache, d, "chrome-linux64/chrome");
      if (fs.existsSync(linuxBin)) return linuxBin;
    }
  }
  return undefined;
}
