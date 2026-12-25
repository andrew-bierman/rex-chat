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

export function loadOrCreateServiceConfig(configPath = defaultServiceConfigPath()): ServiceConfig {
  const resolved = path.resolve(configPath);
  if (fs.existsSync(resolved)) {
    try {
      const raw = fs.readFileSync(resolved, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        typeof (parsed as Record<string, unknown>).host_id === "string" &&
        typeof (parsed as Record<string, unknown>).token === "string" &&
        ((parsed as Record<string, unknown>).token as string).length >= 16
      ) {
        return {
          host_id: (parsed as Record<string, unknown>).host_id as string,
          token: (parsed as Record<string, unknown>).token as string,
          configPath: resolved,
        };
      }
    } catch {
      // Fall through and recreate invalid config
    }
  }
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
