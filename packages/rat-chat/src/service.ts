import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAugmentedPath } from "./cli";
import { OwnerClient, RICH_REQUEST_LIMIT } from "./owner";
import { DEMO_PRESETS, DemoSessionController, createDemoSessions } from "./demo-session";
import { authorizeBearer, loadOrCreateServiceConfig } from "./service-auth";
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
  /** How long to wait for a spawned owner's socket before giving up. */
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

function securityHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    ...extra,
  };
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: securityHeaders({
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    }),
  });
}

async function readJsonBody(req: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const contentLength = req.headers.get("content-length");
  if (contentLength !== null) {
    const parsedLen = Number(contentLength);
    if (!Number.isFinite(parsedLen) || parsedLen < 0 || parsedLen > maxBytes) {
      throw new Error("Request body exceeds size limit.");
    }
  }
  const buf = await req.arrayBuffer();
  if (buf.byteLength === 0 || buf.byteLength > maxBytes) {
    throw new Error("Invalid request body size.");
  }
  const parsed = JSON.parse(new TextDecoder().decode(buf)) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected JSON object.");
  }
  return parsed as Record<string, unknown>;
}

async function waitForSocket(
  socketPath: string,
  timeoutMs = 10_000,
  cancelled: () => boolean = () => false,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cancelled()) {
      return;
    }
    if (fs.existsSync(socketPath)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for owner socket at ${socketPath}`);
}

interface SessionMeta {
  name?: string;
  cwd?: string;
  acp_session_id?: string;
  preset_id?: string;
  created_at?: string;
  preview?: string;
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
  const ownerStartTimeoutMs = options.ownerStartTimeoutMs ?? 10_000;
  const sessionsDir = path.resolve(options.sessionsDir ?? defaultSessionsDir());
  const hostname = os.hostname();
  const rexEndpoint = options.rexEndpoint ?? `local://${hostname}`;

  const config =
    options.token && options.hostId
      ? { host_id: options.hostId, token: options.token }
      : loadOrCreateServiceConfig(options.configPath);
  const token = options.token ?? config.token;
  const hostId = options.hostId ?? config.host_id;

  const presets: PresetConfig[] = options.presets
    ? [...options.presets]
    : demo
      ? [...DEMO_PRESETS]
      : discoverHostPresets(options.customPresetsFile);

  let hostLocation: SessionLocation = {
    endpoint: `http://${host}:${options.port ?? 0}`,
    host_id: hostId,
  };

  const controllers = new Map<string, SessionController>();
  const inactiveSummaries = new Map<string, SessionSummary>();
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

  function refreshSessions(): Promise<SessionSummary[]> {
    if (!refreshInFlight) {
      refreshInFlight = scanSessions().finally(() => {
        refreshInFlight = null;
      });
    }
    return refreshInFlight;
  }

  async function scanSessions(): Promise<SessionSummary[]> {
    if (!demo && fs.existsSync(sessionsDir)) {
      let entries: fs.Dirent[] | null = null;
      try {
        entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
      } catch {
        entries = null;
      }

      if (entries) {
        // Forget offline sessions whose directory has been removed.
        const present = new Set(entries.map((entry) => entry.name));
        for (const id of inactiveSummaries.keys()) {
          if (!present.has(id)) inactiveSummaries.delete(id);
        }
      }

      for (const entry of entries ?? []) {
        const id = entry.name;
        const stateDir = path.join(sessionsDir, id);
        let isDir = entry.isDirectory();
        if (!isDir && entry.isSymbolicLink()) {
          try {
            isDir = fs.statSync(stateDir).isDirectory();
          } catch {
            isDir = false;
          }
        }
        if (!isDir) continue;
        const sockPath = path.join(stateDir, "sock");
        const hasSock = fs.existsSync(sockPath);
        const meta = readSessionMeta(stateDir);

        if (hasSock) {
          inactiveSummaries.delete(id);
          let ctrl = controllers.get(id);
          if (!ctrl) {
            const owner = new OwnerClient(stateDir);
            const ownerCtrl = new OwnerSessionController({
              id,
              name: meta.name ?? id,
              cwd: meta.cwd,
              owner,
              hostLocation,
              onHostEvent: broadcastHostEvent,
            });
            try {
              await ownerCtrl.init();
              // createSession may have registered this session while init ran.
              if (!controllers.has(id)) controllers.set(id, ownerCtrl);
            } catch {
              // Socket exists but owner isn't reachable yet; expose inactive fallback below
              let mtimeIso = new Date().toISOString();
              try {
                mtimeIso = fs.statSync(stateDir).mtime.toISOString();
              } catch {
                // ignore
              }
              inactiveSummaries.set(id, {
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
              });
            }
          }
        } else if (!controllers.has(id) && fs.existsSync(path.join(stateDir, "meta.json"))) {
          let mtimeIso = new Date().toISOString();
          try {
            mtimeIso = fs.statSync(stateDir).mtime.toISOString();
          } catch {
            // ignore
          }
          inactiveSummaries.set(id, {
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
          });
        }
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

  async function spawnOwnerProcess(params: SpawnOwnerParams): Promise<void> {
    if (options.spawnOwner) {
      await options.spawnOwner(params);
      return;
    }
    fs.mkdirSync(params.stateDir, { recursive: true, mode: 0o700 });
    const args = [params.stateDir, "create", ...params.preset.command];
    const child = spawn(ownerBin, args, {
      cwd: params.cwd ?? params.preset.default_cwd ?? os.homedir(),
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        PATH: buildAugmentedPath(),
      },
    });
    // A missing binary or bad cwd surfaces as an "error" event; with no listener
    // that is an uncaught exception. An owner that rejects its arguments exits
    // at once. Report both right away instead of waiting out the socket timeout.
    let settled = false;
    const failed = new Promise<never>((_, reject) => {
      child.once("error", (err) => {
        reject(new Error(`could not run ${ownerBin}: ${err.message}`));
      });
      child.once("exit", (code, signal) => {
        const status = signal !== null ? `signal ${signal}` : `exit code ${code ?? 1}`;
        reject(new Error(`${ownerBin} exited (${status}) before opening its socket`));
      });
    });
    failed.catch(() => {
      // The owner exiting after startup is not a spawn failure.
    });
    child.unref();
    try {
      await Promise.race([
        waitForSocket(path.join(params.stateDir, "sock"), ownerStartTimeoutMs, () => settled),
        failed,
      ]);
    } catch (err) {
      try {
        child.kill();
      } catch {
        // already gone
      }
      throw err;
    } finally {
      settled = true;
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

    const cwd =
      typeof payload.cwd === "string" && payload.cwd.trim().length > 0
        ? payload.cwd.trim()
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
    writeSessionMeta(stateDir, {
      name,
      cwd,
      preset_id: preset.id,
      created_at: new Date().toISOString(),
    });

    try {
      await spawnOwnerProcess({ id, stateDir, preset, cwd });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Nothing is serving this directory; leaving it would list a session
      // that can never be opened.
      fs.rmSync(stateDir, { recursive: true, force: true });
      return jsonResponse(503, { error: `Failed to start session owner: ${msg}` });
    }

    const owner = new OwnerClient(stateDir);
    const ctrl = new OwnerSessionController({
      id,
      name,
      cwd,
      owner,
      hostLocation,
      onHostEvent: broadcastHostEvent,
    });
    try {
      await ctrl.init();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return jsonResponse(503, { error: `Failed to connect to session owner: ${msg}` });
    }

    controllers.set(id, ctrl);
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
    const encoder = new TextEncoder();

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const listener = (event: HostSseEvent) => {
          if (closed) return;
          try {
            controller.enqueue(
              encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
            );
          } catch {
            cleanup();
          }
        };

        const cleanup = () => {
          if (closed) return;
          closed = true;
          if (keepaliveTimer) clearInterval(keepaliveTimer);
          hostSseListeners.delete(listener);
        };

        hostSseListeners.add(listener);
        req.signal.addEventListener("abort", cleanup);

        // Initial hello comment so HTTP headers + stream open immediately
        controller.enqueue(encoder.encode(": connected\n\n"));

        keepaliveTimer = setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            cleanup();
          }
        }, keepaliveMs);
      },
      cancel() {
        closed = true;
        if (keepaliveTimer) clearInterval(keepaliveTimer);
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
          if (closed) return;
          const snap = ctrl.snapshot();
          const sig = stateSignature(snap);
          if (sig !== lastSig) {
            lastSig = sig;
            controller.enqueue(encoder.encode(`event: state\ndata: ${JSON.stringify(snap)}\n\n`));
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
              pushSnapshot();
            } catch {
              // Keep stream alive across transient poll failures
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
    async fetch(req) {
      const url = new URL(req.url);
      const pathname = url.pathname;

      if (!pathname.startsWith("/v1/")) {
        return jsonResponse(404, { error: "Not found." });
      }

      const auth = authorizeBearer(req, token);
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
  const baseUrl = `http://${host}:${actualPort}`;
  hostLocation = {
    endpoint: baseUrl,
    host_id: hostId,
  };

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
      server.stop(closeActiveConnections);
    },
  };
}
