import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ServiceConfig {
  host_id: string;
  token: string;
  configPath: string;
}

export function defaultServiceConfigPath(): string {
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(dataHome, "rat-chat", "service.json");
}

function writeServiceConfig(configPath: string, hostId: string, token: string): void {
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload = JSON.stringify({ host_id: hostId, token }, null, 2) + "\n";
  // Write beside the target and rename over it, so a reader never sees a
  // truncated file. A half-written config reads as invalid, and an invalid
  // config is replaced with a new host identity, which unpairs every client.
  const tmpPath = `${configPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // ignore on platforms without POSIX chmod support
    }
    fs.renameSync(tmpPath, configPath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

/**
 * Reads the config, or returns null when there is none yet. Any other problem
 * throws: replacing a file that is damaged, unreadable or not ours would lose
 * its contents and unpair every client.
 */
function readServiceConfig(resolved: string): ServiceConfig | null {
  let raw: string;
  try {
    raw = fs.readFileSync(resolved, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  let parsed: Partial<Record<string, unknown>> | null = null;
  try {
    parsed = JSON.parse(raw) as Partial<Record<string, unknown>> | null;
  } catch {
    // reported below
  }
  const hostId = parsed?.host_id;
  const token = parsed?.token;
  if (
    typeof hostId !== "string" ||
    hostId.trim().length === 0 ||
    typeof token !== "string" ||
    token.trim().length < 16 ||
    token !== token.trim()
  ) {
    throw new Error(
      `${resolved} is not a valid rat-service config. Fix it, or delete it to create a new host identity.`,
    );
  }
  try {
    // The file holds a secret; tighten one that was copied or edited by hand.
    if ((fs.statSync(resolved).mode & 0o077) !== 0) fs.chmodSync(resolved, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod support
  }
  return { host_id: hostId, token, configPath: resolved };
}

/** Returns the live token, re-reading the config whenever the file is replaced. */
export function watchServiceToken(configPath: string, initialToken: string): () => string {
  const stamp = (): string => {
    const stat = fs.statSync(configPath);
    return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  };
  let token = initialToken;
  let seen = "";
  return () => {
    try {
      const next = stamp();
      if (next !== seen) {
        token = readServiceConfig(configPath)?.token ?? token;
        seen = next;
      }
    } catch {
      // Missing or damaged config: keep the last token that worked.
    }
    return token;
  };
}

/** Builds an http URL for a bind address, bracketing IPv6 literals. */
export function formatHostUrl(host: string, port: number): string {
  return `http://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;
}

export function loadOrCreateServiceConfig(configPath = defaultServiceConfigPath()): ServiceConfig {
  const resolved = path.resolve(configPath);
  const existing = readServiceConfig(resolved);
  if (existing) return existing;
  const hostId = crypto.randomUUID();
  const token = crypto.randomBytes(32).toString("hex");
  writeServiceConfig(resolved, hostId, token);
  return { host_id: hostId, token, configPath: resolved };
}

export function rotateServiceToken(configPath = defaultServiceConfigPath()): ServiceConfig {
  const resolved = path.resolve(configPath);
  const existing = loadOrCreateServiceConfig(resolved);
  const nextToken = crypto.randomBytes(32).toString("hex");
  writeServiceConfig(resolved, existing.host_id, nextToken);
  return {
    host_id: existing.host_id,
    token: nextToken,
    configPath: resolved,
  };
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function authorizeBearer(
  req: Request,
  expectedToken: string,
): { ok: true } | { ok: false; status: 401; error: string } {
  const authHeader = req.headers.get("authorization");
  if (!authHeader) {
    return { ok: false, status: 401, error: "Missing Authorization header." };
  }
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match || !match[1]) {
    return { ok: false, status: 401, error: "Expected Authorization: Bearer <token>." };
  }
  const provided = match[1].trim();
  if (!provided || !timingSafeEqualStr(provided, expectedToken)) {
    return { ok: false, status: 401, error: "Invalid Bearer token." };
  }
  return { ok: true };
}

export function formatPairingUri(baseUrl: string, token: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  return `canal://connect?url=${encodeURIComponent(cleanBase)}&token=${encodeURIComponent(token)}`;
}
