import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHome } from "./attachments";
import { DEMO_PRESETS, DemoSessionController, createDemoSessions } from "./demo-session";
import { HostEventLog } from "./host-event-log";
import { jsonResponse, parseRequestUrl, readJsonBody } from "./http";
import { OwnerClient, RICH_REQUEST_LIMIT } from "./owner";
import { authorizeBearer, formatHostUrl, loadOrCreateServiceConfig, watchServiceToken } from "./service-auth";
import { withCompression } from "./service-compress";
import { createHistoryRoutes } from "./service-history";
import { discoverHostPresets, toPublicPresets } from "./service-presets";
import { createSessionResumer } from "./service-resume";
import { createSessionScanner, writeSessionMeta } from "./service-scanner";
import { startOwnerProcess, type OwnerProcess, type SpawnOwnerParams } from "./service-spawner";
import { serveHostEvents, serveSessionEvents } from "./service-sse";
import type {
  CreateSessionResponse,
  HealthResponse,
  HostSseEvent,
  PresetConfig,
  SessionListResponse,
  SessionLocation,
  SessionSummary,
} from "./service-types";
import { OwnerSessionController, type SessionController } from "./session-controller";

export type { SpawnOwnerParams } from "./service-spawner";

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

export function defaultSessionsDir(): string {
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(dataHome, "rat-chat", "sessions");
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
  const creating = new Set<string>();
  const hostEvents = new HostEventLog();
  let demoCreatedSeq = 0;

  function broadcastHostEvent(event: HostSseEvent): void {
    hostEvents.append(event);
  }

  if (demo) {
    for (const c of createDemoSessions(hostLocation, demoStepMs, broadcastHostEvent)) {
      controllers.set(c.id, c);
    }
  }

  const { refreshSessions, listSessionIds, describeSession } = createSessionScanner({
    demo,
    sessionsDir,
    controllers,
    creating,
    getHostLocation: () => hostLocation,
    broadcastHostEvent,
  });

  const history = createHistoryRoutes({ demo, sessionsDir, controllers, listSessionIds, describeSession });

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
      ownerProcess = await startOwnerProcess({ id, stateDir, preset, cwd }, owner, {
        ownerBin,
        ownerStartTimeoutMs,
        spawnOwner: options.spawnOwner,
      });
      // A new owner on a busy host can take longer to answer than an ordinary
      // request is given, so its first answer gets the whole start timeout.
      await ctrl.init({ timeoutMs: ownerStartTimeoutMs });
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

  const resumeSession = createSessionResumer({
    demo,
    sessionsDir,
    ownerBin,
    ownerStartTimeoutMs,
    controllers,
    listSessionIds,
    resolveController,
    getHostLocation: () => hostLocation,
  });

  const server = Bun.serve({
    hostname: host,
    port: options.port ?? 0,
    idleTimeout: 255,
    // A chunked body has no Content-Length to check, so bound it where it is read.
    maxRequestBodySize: RICH_REQUEST_LIMIT,
    development: false,
    error: () => jsonResponse(500, { error: "Internal error." }),
    fetch: withCompression(async (req) => {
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
        return serveHostEvents({
          req,
          log: hostEvents,
          listSessions: refreshSessions,
          currentToken,
          keepaliveMs,
        });
      }

      if (pathname === "/v1/search" && req.method === "GET") {
        return history.search(url.searchParams, req.signal);
      }

      const sessionMatch = pathname.match(/^\/v1\/sessions\/([^/]+)\/(state|events|history|resume|send|permission|stop)$/);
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
        if (action === "history" && req.method === "GET") {
          return history.page(sessionId, url.searchParams);
        }
        if (action === "resume" && req.method === "POST") {
          const res = await resumeSession(sessionId);
          return jsonResponse(res.status, res.body);
        }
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
          return serveSessionEvents({
            req,
            ctrl,
            controllers,
            currentToken,
            keepaliveMs,
            activePollMs,
            idlePollMs,
            delta: url.searchParams.get("delta") === "1",
          });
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
    }),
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
    if (!demo && hostEvents.listenerCount > 0) void refreshSessions().catch(() => {});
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
      hostEvents.clear();
      clearInterval(hostPollTimer);
      server.stop(closeActiveConnections);
    },
  };
}
