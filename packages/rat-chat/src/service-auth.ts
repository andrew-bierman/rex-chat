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
  let token = initialToken;
  let hasSeen = false;
  let seenIno = -1;
  let seenMtimeMs = -1;
  let seenSize = -1;
  return () => {
    try {
      const stat = fs.statSync(configPath);
      if (
        !hasSeen ||
        stat.ino !== seenIno ||
        stat.mtimeMs !== seenMtimeMs ||
        stat.size !== seenSize
      ) {
        token = readServiceConfig(configPath)?.token ?? token;
        hasSeen = true;
        seenIno = stat.ino;
        seenMtimeMs = stat.mtimeMs;
        seenSize = stat.size;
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
  const lenA = Buffer.byteLength(a, "utf8");
  const lenB = Buffer.byteLength(b, "utf8");
  if (lenA !== lenB) return false;
  if (lenA === 0) return true;
  return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function isAsciiSpace(code: number): boolean {
  return code === 32 || code === 9 || (code >= 10 && code <= 13);
}

function hasBearerPrefix(header: string): boolean {
  return (
    (header.charCodeAt(0) | 32) === 98 && // 'b'
    (header.charCodeAt(1) | 32) === 101 && // 'e'
    (header.charCodeAt(2) | 32) === 97 && // 'a'
    (header.charCodeAt(3) | 32) === 114 && // 'r'
    (header.charCodeAt(4) | 32) === 101 && // 'e'
    (header.charCodeAt(5) | 32) === 114 // 'r'
  );
}

export function authorizeBearer(
  req: Request,
  expectedToken: string,
): { ok: true } | { ok: false; status: 401; error: string } {
  const authHeader = req.headers.get("authorization");
  if (!authHeader) {
    return { ok: false, status: 401, error: "Missing Authorization header." };
  }
  const len = authHeader.length;
  if (len < 8 || !hasBearerPrefix(authHeader) || !isAsciiSpace(authHeader.charCodeAt(6))) {
    return { ok: false, status: 401, error: "Expected Authorization: Bearer <token>." };
  }
  let start = 7;
  while (start < len && isAsciiSpace(authHeader.charCodeAt(start))) {
    start += 1;
  }
  if (start === len) {
    return { ok: false, status: 401, error: "Invalid Bearer token." };
  }
  let end = len;
  while (end > start && isAsciiSpace(authHeader.charCodeAt(end - 1))) {
    end -= 1;
  }
  for (let i = start; i < end; i += 1) {
    const c = authHeader.charCodeAt(i);
    if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) {
      return { ok: false, status: 401, error: "Expected Authorization: Bearer <token>." };
    }
  }
  const provided = authHeader.slice(start, end);
  if (!provided || !timingSafeEqualStr(provided, expectedToken)) {
    return { ok: false, status: 401, error: "Invalid Bearer token." };
  }
  return { ok: true };
}

export function formatPairingUri(baseUrl: string, token: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  return `canal://connect?url=${encodeURIComponent(cleanBase)}&token=${encodeURIComponent(token)}`;
}
