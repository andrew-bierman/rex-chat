import fs from "node:fs";
import path from "node:path";
import { OwnerClient } from "./owner";
import type { HostSseEvent, SessionLocation, SessionSummary } from "./service-types";
import { OwnerSessionController, type SessionController } from "./session-controller";

/** How long one unresponsive owner may hold up a session list. */
export const OWNER_PROBE_TIMEOUT_MS = 1_500;

export interface SessionMeta {
  name?: string;
  cwd?: string;
  acp_session_id?: string;
  preset_id?: string;
  created_at?: string;
  preview?: string;
}

export async function settleWithin(work: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    work.catch(() => {}),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  clearTimeout(timer);
}

export async function mapWithConcurrency<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const next = items[index++];
      if (next !== undefined) {
        await fn(next);
      }
    }
  });
  await Promise.all(workers);
}

export function readSessionMeta(stateDir: string): SessionMeta {
  try {
    const raw = fs.readFileSync(path.join(stateDir, "meta.json"), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as SessionMeta;
    }
  } catch {
    // ignore missing or malformed meta.json
  }
  return {};
}

export function writeSessionMeta(stateDir: string, meta: SessionMeta): void {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
}

/** Names of the session directories, or null when the root cannot be read. */
export function listStateDirs(sessionsDir: string): string[] | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
  return entries
    .filter((entry) => {
      if (entry.isDirectory()) return true;
      if (!entry.isSymbolicLink()) return false;
      try {
        return fs.statSync(path.join(sessionsDir, entry.name)).isDirectory();
      } catch {
        return false;
      }
    })
    .map((entry) => entry.name);
}

export interface SessionScannerDeps {
  demo: boolean;
  sessionsDir: string;
  controllers: Map<string, SessionController>;
  creating: Set<string>;
  getHostLocation: () => SessionLocation;
  broadcastHostEvent: (event: HostSseEvent) => void;
}

export function createSessionScanner(deps: SessionScannerDeps) {
  const { demo, sessionsDir, controllers, creating, getHostLocation, broadcastHostEvent } = deps;
  const inactiveSummaries = new Map<string, SessionSummary>();
  const metaCache = new Map<string, { mtimeMs: number; size: number; meta: SessionMeta }>();
  // Concurrent callers share one scan. Without this, two overlapping scans both
  // miss the controller map, each build a controller for the same session, and
  // the second overwrites the first while clients are still bound to it.
  let refreshInFlight: Promise<SessionSummary[]> | null = null;

  function readSessionMetaCached(id: string, stateDir: string): SessionMeta {
    const metaPath = path.join(stateDir, "meta.json");
    let stat: fs.Stats;
    try {
      stat = fs.statSync(metaPath);
    } catch {
      metaCache.delete(id);
      return {};
    }
    const cached = metaCache.get(id);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.meta;
    }
    const meta = readSessionMeta(stateDir);
    metaCache.set(id, { mtimeMs: stat.mtimeMs, size: stat.size, meta });
    return meta;
  }

  function offlineSummary(id: string, stateDir: string): SessionSummary {
    const meta = readSessionMetaCached(id, stateDir);
    let mtimeIso = new Date().toISOString();
    try {
      mtimeIso = fs.statSync(stateDir).mtime.toISOString();
    } catch {
      // ignore
    }
    return {
      id,
      name: meta.name ?? id,
      ...(meta.cwd ? { cwd: meta.cwd } : {}),
      acp_session_id: meta.acp_session_id ?? "",
      status: "Offline",
      blocked: false,
      pending_permissions: 0,
      last_activity_at: meta.created_at ?? mtimeIso,
      preview: meta.preview ?? "",
      active: false,
      location: { ...getHostLocation() },
    };
  }

  async function scanSession(id: string): Promise<void> {
    // createSession registers its own controller once the owner is up.
    if (creating.has(id)) return;
    const stateDir = path.join(sessionsDir, id);
    const existing = controllers.get(id);
    if (existing) {
      // Nothing else polls a session that no client is streaming. An owner
      // that hangs must not hold up the whole list.
      await settleWithin(existing.sync(), OWNER_PROBE_TIMEOUT_MS);
      return;
    }
    if (!fs.existsSync(path.join(stateDir, "sock"))) {
      if (fs.existsSync(path.join(stateDir, "meta.json"))) {
        inactiveSummaries.set(id, offlineSummary(id, stateDir));
      }
      return;
    }
    const meta = readSessionMetaCached(id, stateDir);
    const ctrl = new OwnerSessionController({
      id,
      name: meta.name ?? id,
      cwd: meta.cwd,
      owner: new OwnerClient(stateDir),
      hostLocation: getHostLocation(),
      onHostEvent: broadcastHostEvent,
    });
    try {
      await ctrl.init({ timeoutMs: OWNER_PROBE_TIMEOUT_MS });
      controllers.set(id, ctrl);
      inactiveSummaries.delete(id);
    } catch {
      // The socket exists but its owner is not reachable.
      inactiveSummaries.set(id, offlineSummary(id, stateDir));
    }
  }

  async function scanSessions(): Promise<SessionSummary[]> {
    if (!demo) {
      const ids = listStateDirs(sessionsDir);
      if (ids) {
        // Forget sessions whose directory has been removed.
        const present = new Set(ids);
        for (const id of inactiveSummaries.keys()) {
          if (!present.has(id)) inactiveSummaries.delete(id);
        }
        for (const id of metaCache.keys()) {
          if (!present.has(id)) metaCache.delete(id);
        }
        for (const [id, ctrl] of controllers) {
          if (!present.has(id)) {
            controllers.delete(id);
            ctrl.dispose();
          }
        }
        await mapWithConcurrency(ids, 8, (id) => scanSession(id));
      }
    }

    const hostLocation = getHostLocation();
    const list: SessionSummary[] = [];
    for (const ctrl of controllers.values()) {
      list.push(ctrl.summary(hostLocation));
    }
    for (const summary of inactiveSummaries.values()) {
      if (!controllers.has(summary.id)) {
        list.push(summary);
      }
    }
    list.sort((a, b) => b.last_activity_at.localeCompare(a.last_activity_at));
    return list;
  }

  function refreshSessions(): Promise<SessionSummary[]> {
    if (!refreshInFlight) {
      refreshInFlight = scanSessions().finally(() => {
        refreshInFlight = null;
      });
    }
    return refreshInFlight;
  }

  /** What is known about a session now, without asking its owner. */
  function describeSession(id: string): SessionSummary {
    return controllers.get(id)?.summary(getHostLocation()) ?? offlineSummary(id, path.join(sessionsDir, id));
  }

  return { refreshSessions, listSessionIds: () => listStateDirs(sessionsDir), describeSession };
}
