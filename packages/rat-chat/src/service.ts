import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAugmentedPath } from "./cli";
import { canPushSnapshot, jsonResponse, parseRequestUrl, readJsonBody, securityHeaders } from "./http";
import { expandHome } from "./attachments";
import { OwnerClient, RICH_REQUEST_LIMIT } from "./owner";
import { DEMO_PRESETS, DemoSessionController, createDemoSessions } from "./demo-session";
import { authorizeBearer, formatHostUrl, loadOrCreateServiceConfig, watchServiceToken } from "./service-auth";
import { discoverHostPresets, toPublicPresets } from "./service-presets";
import type {
  CreateSessionResponse,
  HealthResponse,
  HostSseEvent,
  PresetConfig,
  SessionListResponse,
  SessionLocation,
  SessionSummary,
} from "./service-types";
import {
  OwnerSessionController,
  stateSignature,
  type SessionController,
} from "./session-controller";

export interface SpawnOwnerParams {
  id: string;
  stateDir: string;
  preset: PresetConfig;
  cwd?: string;
}

export interface ChatServiceOptions {
  host?: string;
  port?: number;
  token?: string;
  hostId?: string;
  configPath?: string;
  sessionsDir?: string;
  ownerBin?: string;
  presets?: PresetConfig[];
  customPresetsFile?: string;
  demo?: boolean;
  demoStepMs?: number;
  activePollMs?: number;
  idlePollMs?: number;
  keepaliveMs?: number;
  rexEndpoint?: string;
  spawnOwner?: (params: SpawnOwnerParams) => Promise<void>;
  /** How often to poll sessions while a client is on `/v1/events`. */
  hostPollMs?: number;
  /** How long to wait for a spawned owner and its agent before giving up. */
  ownerStartTimeoutMs?: number;
}

export interface ChatService {
  readonly host: string;
  readonly port: number;
  readonly hostId: string;
  readonly token: string;
  readonly url: string;
  readonly demo: boolean;
  refreshSessions(): Promise<SessionSummary[]>;
  stop(closeActiveConnections?: boolean): void;
}

function defaultSessionsDir(): string {
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(dataHome, "rat-chat", "sessions");
}

/** How long one unresponsive owner may hold up a session list. */
const OWNER_PROBE_TIMEOUT_MS = 1_500;

async function settleWithin(work: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    work.catch(() => {}),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  clearTimeout(timer);
}

interface OwnerProcess {
  kill(): void;
}

interface SessionMeta {
  name?: string;
  cwd?: string;
  acp_session_id?: string;
  preset_id?: string;
  created_at?: string;
  preview?: string;
}

async function mapWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.min(limit, items.length);
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        await worker(items[index]!);
      }
    }),
  );
}

function readSessionMeta(stateDir: string): SessionMeta {
  const metaPath = path.join(stateDir, "meta.json");
  if (!fs.existsSync(metaPath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as SessionMeta;
    }
  } catch {
    // ignore invalid metadata
  }
  return {};
}

function writeSessionMeta(stateDir: string, meta: SessionMeta): void {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, "meta.json"), JSON.stringify(meta, null, 2) + "\n", "utf8");
}

export async function startChatService(options: ChatServiceOptions = {}): Promise<ChatService> {
  const demo = Boolean(options.demo);
  const host = options.host ?? "127.0.0.1";
  const activePollMs = options.activePollMs ?? 75;
  const idlePollMs = options.idlePollMs ?? 500;
  const keepaliveMs = options.keepaliveMs ?? 15_000;
  const demoStepMs = options.demoStepMs ?? 40;
  const ownerBin = options.ownerBin ?? process.env.RAT_REX_OWNER ?? "rat-rex-owner";
  const ownerStartTimeoutMs = options.ownerStartTimeoutMs ?? 30_000;
  const hostPollMs = options.hostPollMs ?? 1_000;
  const sessionsDir = path.resolve(options.sessionsDir ?? defaultSessionsDir());
  const hostname = os.hostname();
  const rexEndpoint = options.rexEndpoint ?? `local://${hostname}`;

  const config =
    options.token && options.hostId
      ? { host_id: options.hostId, token: options.token }
      : loadOrCreateServiceConfig(options.configPath);
  const token = options.token ?? config.token;
  // `rat-service token --rotate` runs in another process; without this the old
  // token would keep working until the service restarts.
  const currentToken =
    options.token === undefined && "configPath" in config
      ? watchServiceToken(config.configPath, token)
      : () => token;
  const hostId = options.hostId ?? config.host_id;

  const presets: PresetConfig[] = options.presets
    ? [...options.presets]
    : demo
      ? [...DEMO_PRESETS]
      : discoverHostPresets(options.customPresetsFile);

  let hostLocation: SessionLocation = {
    endpoint: formatHostUrl(host, options.port ?? 0),
    host_id: hostId,
  };

  const controllers = new Map<string, SessionController>();
  const inactiveSummaries = new Map<string, SessionSummary>();
  const creating = new Set<string>();
  const hostSseListeners = new Set<(event: HostSseEvent) => void>();
  let demoCreatedSeq = 0;

  function broadcastHostEvent(event: HostSseEvent): void {
    for (const listener of hostSseListeners) {
      try {
        listener(event);
      } catch {
        // ignore closed listener
      }
    }
  }

  if (demo) {
    for (const c of createDemoSessions(hostLocation, demoStepMs, broadcastHostEvent)) {
      controllers.set(c.id, c);
    }
  }

  // Concurrent callers share one scan. Without this, two overlapping scans both
  // miss the controller map, each build a controller for the same session, and
  // the second overwrites the first while clients are still bound to it.
  let refreshInFlight: Promise<SessionSummary[]> | null = null;
  const metaCache = new Map<string, { mtimeMs: number; size: number; meta: SessionMeta }>();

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

  function refreshSessions(): Promise<SessionSummary[]> {
    if (!refreshInFlight) {
      refreshInFlight = scanSessions().finally(() => {
        refreshInFlight = null;
      });
    }
    return refreshInFlight;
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
      location: { ...hostLocation },
    };
  }

  function listStateDirs(): string[] | null {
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
      hostLocation,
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
      const ids = listStateDirs();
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

  /** Starts the owner and resolves once it answers, which is after its agent has a session. */
  async function startOwner(params: SpawnOwnerParams, owner: OwnerClient): Promise<OwnerProcess> {
    if (options.spawnOwner) {
      await options.spawnOwner(params);
      return { kill: () => {} };
    }
    fs.mkdirSync(params.stateDir, { recursive: true, mode: 0o700 });
    const stderrPath = path.join(params.stateDir, "owner.stderr.log");
    const stderrFd = fs.openSync(stderrPath, "w", 0o600);
    let child: ChildProcess;
    try {
      child = spawn(ownerBin, [params.stateDir, "create", ...params.preset.command], {
        cwd: params.cwd ?? os.homedir(),
        detached: true,
        stdio: ["ignore", "ignore", stderrFd],
        env: {
          ...process.env,
          PATH: buildAugmentedPath(),
        },
      });
    } finally {
      fs.closeSync(stderrFd);
    }
    const stderrDetail = (): string => {
      try {
        const detail = fs.readFileSync(stderrPath, "utf8").trim();
        return detail ? `: ${detail.slice(-500)}` : "";
      } catch {
        return "";
      }
    };
    // A missing binary or bad cwd surfaces as an "error" event; with no listener
    // that is an uncaught exception. An owner that rejects its arguments, or
    // whose agent refuses a session, exits. Report both right away.
    const failed = new Promise<never>((_, reject) => {
      child.once("error", (err) => {
        reject(new Error(`could not run ${ownerBin}: ${err.message}`));
      });
      child.once("exit", (code, signal) => {
        const status = signal !== null ? `signal ${signal}` : `exit code ${code ?? 1}`;
        reject(new Error(`${ownerBin} exited (${status}) before opening its socket${stderrDetail()}`));
      });
    });
    failed.catch(() => {
      // The owner exiting after startup is not a spawn failure.
    });
    child.unref();
    const kill = () => {
      try {
        child.kill();
      } catch {
        // already gone
      }
    };

    // The socket appears before the agent has a session, so its existence does
    // not mean the owner is ready. Only an answer does.
    const deadline = Date.now() + ownerStartTimeoutMs;
    try {
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Timed out waiting for the agent to start${stderrDetail()}`);
        }
        const ready = await Promise.race([
          owner.discover({ timeoutMs: remaining }).then(
            () => true,
            () => false,
          ),
          failed,
        ]);
        if (ready) return { kill };
        await Promise.race([new Promise((r) => setTimeout(r, 50)), failed]);
      }
    } catch (err) {
      kill();
      throw err;
    }
  }

  async function createSession(payload: Record<string, unknown>): Promise<Response> {
    if ("command" in payload || "bin" in payload) {
      return jsonResponse(400, {
        error: "Client cannot specify executable commands; use preset_id.",
      });
    }
    const presetId = payload.preset_id;
    if (typeof presetId !== "string" || !presetId) {
      return jsonResponse(400, { error: "preset_id is required." });
    }
    const preset = presets.find((p) => p.id === presetId);
    if (!preset) {
      return jsonResponse(400, { error: `Unknown preset_id "${presetId}".` });
    }

    for (const field of ["cwd", "name"] as const) {
      if (payload[field] !== undefined && payload[field] !== null) {
        if (typeof payload[field] !== "string") {
          return jsonResponse(400, { error: `${field} must be a string.` });
        }
        if (payload[field].includes("\0")) {
          return jsonResponse(400, { error: `${field} must not contain NUL bytes.` });
        }
      }
    }

    const cwd =
      typeof payload.cwd === "string" && payload.cwd.trim().length > 0
        ? expandHome(payload.cwd.trim())
        : preset.default_cwd;
    const customName =
      typeof payload.name === "string" && payload.name.trim().length > 0
        ? payload.name.trim()
        : undefined;

    if (demo) {
      demoCreatedSeq += 1;
      const id = `demo-session-${demoCreatedSeq}`;
      const ctrl = new DemoSessionController({
        id,
        name: customName ?? `${preset.label} #${demoCreatedSeq}`,
        cwd: cwd ?? "/workspace/demo",
        stepMs: demoStepMs,
        hostLocation,
        onHostEvent: broadcastHostEvent,
      });
      controllers.set(id, ctrl);
      const summary = ctrl.summary(hostLocation);
      const body: CreateSessionResponse = {
        session: summary,
        state: ctrl.snapshot(),
      };
      broadcastHostEvent({ type: "session_created", session: summary });
      return jsonResponse(201, body);
    }

    if (cwd !== undefined) {
      if (!path.isAbsolute(cwd)) {
        return jsonResponse(400, { error: `cwd "${cwd}" must be an absolute path.` });
      }
      let cwdIsDir = false;
      try {
        cwdIsDir = fs.statSync(cwd).isDirectory();
      } catch {
        cwdIsDir = false;
      }
      if (!cwdIsDir) {
        return jsonResponse(400, { error: `cwd "${cwd}" is not an existing directory.` });
      }
    }

    const id = `chat-${crypto.randomUUID().slice(0, 8)}`;
    const stateDir = path.join(sessionsDir, id);
    const name = customName ?? `${preset.label}`;
    const owner = new OwnerClient(stateDir);
    const ctrl = new OwnerSessionController({
      id,
      name,
      cwd,
      owner,
      hostLocation,
      onHostEvent: broadcastHostEvent,
    });
    // Keep a concurrent scan from building a second controller for this session.
    creating.add(id);
    let ownerProcess: OwnerProcess | null = null;
    try {
      writeSessionMeta(stateDir, {
        name,
        cwd,
        preset_id: preset.id,
        created_at: new Date().toISOString(),
      });
      ownerProcess = await startOwner({ id, stateDir, preset, cwd }, owner);
      await ctrl.init();
      controllers.set(id, ctrl);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Leave neither an owner nobody can reach nor a session that can never
      // be opened.
      ownerProcess?.kill();
      ctrl.dispose();
      fs.rmSync(stateDir, { recursive: true, force: true });
      return jsonResponse(503, { error: `Failed to start session owner: ${msg}` });
    } finally {
      creating.delete(id);
    }

    const summary = ctrl.summary(hostLocation);
    const body: CreateSessionResponse = {
      session: summary,
      state: ctrl.snapshot(),
    };
    broadcastHostEvent({ type: "session_created", session: summary });
    return jsonResponse(201, body);
  }

  async function resolveController(id: string): Promise<SessionController | null> {
    const existing = controllers.get(id);
    if (existing) return existing;
    await refreshSessions();
    return controllers.get(id) ?? null;
  }

  function serveHostEvents(req: Request): Response {
    let closed = false;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    let listener: ((event: HostSseEvent) => void) | null = null;
    const encoder = new TextEncoder();
    const streamToken = currentToken();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (keepaliveTimer) clearInterval(keepaliveTimer);
      if (listener) {
        hostSseListeners.delete(listener);
        listener = null;
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        listener = (event: HostSseEvent) => {
          if (closed || !canPushSnapshot(controller)) return;
          try {
            controller.enqueue(
              encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
            );
          } catch {
            cleanup();
          }
        };

        hostSseListeners.add(listener);
        req.signal.addEventListener("abort", cleanup);

        // Initial hello comment so HTTP headers + stream open immediately
        controller.enqueue(encoder.encode(": connected\n\n"));

        keepaliveTimer = setInterval(() => {
          if (closed) return;
          try {
            if (currentToken() !== streamToken) {
              cleanup();
              try {
                controller.close();
              } catch {
                // ignore
              }
              return;
            }
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            cleanup();
          }
        }, keepaliveMs);
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: securityHeaders({
        "Content-Type": "text/event-stream; charset=utf-8",
        Connection: "keep-alive",
      }),
    });
  }

  function serveSessionEvents(req: Request, ctrl: SessionController): Response {
    let closed = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    let wakeResolve: (() => void) | null = null;
    let unsubscribe: (() => void) | null = null;
    const streamToken = currentToken();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (pollTimer) clearTimeout(pollTimer);
      if (keepaliveTimer) clearInterval(keepaliveTimer);
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      if (wakeResolve) {
        wakeResolve();
        wakeResolve = null;
      }
    };

    const onNotify = () => {
      if (wakeResolve) {
        wakeResolve();
        wakeResolve = null;
      }
    };

    unsubscribe = ctrl.subscribe(onNotify);
    req.signal.addEventListener("abort", cleanup);

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let lastSig = "";

        const pushSnapshot = () => {
          if (closed || !canPushSnapshot(controller)) return;
          const snap = ctrl.snapshot();
          const sig = stateSignature(snap);
          if (sig !== lastSig) {
            lastSig = sig;
            try {
              controller.enqueue(encoder.encode(`event: state\ndata: ${JSON.stringify(snap)}\n\n`));
            } catch {
              cleanup();
            }
          }
        };

        keepaliveTimer = setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            cleanup();
          }
        }, keepaliveMs);

        const loop = async () => {
          while (!closed) {
            try {
              await ctrl.sync();
            } catch {
              // Keep the stream alive. A lost owner changes the state too, so
              // the client still needs the snapshot below.
            }
            pushSnapshot();
            // The session was removed, or its token was rotated away.
            if (controllers.get(ctrl.id) !== ctrl || currentToken() !== streamToken) {
              cleanup();
              try {
                controller.close();
              } catch {
                // ignore
              }
              break;
            }
            if (closed) break;
            const snap = ctrl.snapshot();
            const delay = snap.turn?.active || snap.pending !== null ? activePollMs : idlePollMs;
            await new Promise<void>((resolve) => {
              wakeResolve = resolve;
              pollTimer = setTimeout(() => {
                wakeResolve = null;
                resolve();
              }, delay);
            });
            if (pollTimer) {
              clearTimeout(pollTimer);
              pollTimer = null;
            }
          }
        };

        void loop().catch(() => {
          cleanup();
          try {
            controller.close();
          } catch {
            // ignore
          }
        });
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: securityHeaders({
        "Content-Type": "text/event-stream; charset=utf-8",
        Connection: "keep-alive",
      }),
    });
  }

  const server = Bun.serve({
    hostname: host,
    port: options.port ?? 0,
    idleTimeout: 255,
    // A chunked body has no Content-Length to check, so bound it where it is read.
    maxRequestBodySize: RICH_REQUEST_LIMIT,
    development: false,
    error: () => jsonResponse(500, { error: "Internal error." }),
    async fetch(req) {
      const url = parseRequestUrl(req);
      if (!url) return jsonResponse(400, { error: "Malformed request URL or Host header." });
      const pathname = url.pathname;

      if (!pathname.startsWith("/v1/")) {
        return jsonResponse(404, { error: "Not found." });
      }

      const auth = authorizeBearer(req, currentToken());
      if (!auth.ok) {
        return jsonResponse(auth.status, { error: auth.error });
      }

      if (pathname === "/v1/health" && req.method === "GET") {
        const health: HealthResponse = {
          api_version: 1,
          host_id: hostId,
          hostname,
          rex_endpoint: rexEndpoint,
          presets: toPublicPresets(presets),
          demo,
        };
        return jsonResponse(200, health);
      }

      if (pathname === "/v1/sessions" && req.method === "GET") {
        const sessions = await refreshSessions();
        const body: SessionListResponse = { sessions };
        return jsonResponse(200, body);
      }

      if (pathname === "/v1/sessions" && req.method === "POST") {
        let payload: Record<string, unknown>;
        try {
          payload = await readJsonBody(req, 64 * 1024);
        } catch (err) {
          return jsonResponse(400, { error: err instanceof Error ? err.message : "Invalid JSON body." });
        }
        return createSession(payload);
      }

      if (pathname === "/v1/events" && req.method === "GET") {
        return serveHostEvents(req);
      }

      const sessionMatch = pathname.match(/^\/v1\/sessions\/([^/]+)\/(state|events|send|permission|stop)$/);
      if (sessionMatch) {
        let sessionId: string;
        try {
          sessionId = decodeURIComponent(sessionMatch[1]);
        } catch {
          return jsonResponse(400, { error: "Malformed session id." });
        }
        if (
          !sessionId ||
          sessionId === "." ||
          sessionId === ".." ||
          sessionId.includes("/") ||
          sessionId.includes("\\") ||
          sessionId.includes("\0")
        ) {
          return jsonResponse(400, { error: "Malformed session id." });
        }
        const action = sessionMatch[2];
        const ctrl = await resolveController(sessionId);
        if (!ctrl) {
          return jsonResponse(404, { error: `Session "${sessionId}" not found.` });
        }

        if (action === "state" && req.method === "GET") {
          try {
            await ctrl.sync();
          } catch {
            return jsonResponse(503, { error: "Owner unavailable." });
          }
          return jsonResponse(200, ctrl.snapshot());
        }

        if (action === "events" && req.method === "GET") {
          return serveSessionEvents(req, ctrl);
        }

        if (action === "send" && req.method === "POST") {
          let payload: Record<string, unknown>;
          try {
            payload = await readJsonBody(req, RICH_REQUEST_LIMIT);
          } catch (err) {
            return jsonResponse(400, { error: err instanceof Error ? err.message : "Invalid body." });
          }
          const res = await ctrl.send(payload);
          return jsonResponse(res.status, res.body);
        }

        if (action === "permission" && req.method === "POST") {
          let payload: Record<string, unknown>;
          try {
            payload = await readJsonBody(req, 64 * 1024);
          } catch (err) {
            return jsonResponse(400, { error: err instanceof Error ? err.message : "Invalid body." });
          }
          const res = await ctrl.permission(payload);
          return jsonResponse(res.status, res.body);
        }

        if (action === "stop" && req.method === "POST") {
          let payload: Record<string, unknown>;
          try {
            payload = await readJsonBody(req, 64 * 1024);
          } catch (err) {
            return jsonResponse(400, { error: err instanceof Error ? err.message : "Invalid body." });
          }
          const res = await ctrl.stop(payload);
          return jsonResponse(res.status, res.body);
        }
      }

      return jsonResponse(404, { error: "Not found." });
    },
  });

  const actualPort = server.port ?? 0;
  const baseUrl = formatHostUrl(host, actualPort);
  hostLocation = {
    endpoint: baseUrl,
    host_id: hostId,
  };

  // Controllers only move when something syncs them. A client that watches just
  // the host stream would otherwise never hear that a session needs permission.
  const hostPollTimer = setInterval(() => {
    if (!demo && hostSseListeners.size > 0) void refreshSessions().catch(() => {});
  }, hostPollMs);

  if (!demo) {
    await refreshSessions().catch(() => {});
  }

  return {
    host,
    port: actualPort,
    hostId,
    token,
    url: baseUrl,
    demo,
    refreshSessions,
    stop(closeActiveConnections = true) {
      for (const ctrl of controllers.values()) {
        ctrl.dispose();
      }
      controllers.clear();
      hostSseListeners.clear();
      clearInterval(hostPollTimer);
      server.stop(closeActiveConnections);
    },
  };
}
