import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { createAssetResolver } from "./assets";
import {
  BRIDGE_CSP_HEADER,
  createBridgeSseResponse,
  isBridgeApiAuthorized,
  jsonResponse as baseJsonResponse,
  parseRequestUrl,
  readJsonBody,
  securityHeaders as baseSecurityHeaders,
  serveBridgeAsset,
} from "./http";
import { OwnerClient, RICH_REQUEST_LIMIT, type DiscoverResult, type ReplayTurn, type TurnSnapshot } from "./owner";
import { createChatStateDeltaFormatter, OwnerSessionController, stateSignature } from "./session-controller";

export interface OfferItem {
  turn_id: string;
  permission_id: number;
  option_id: string;
  label: string;
  kind: string;
  title: string;
}

export interface ChatStateSnapshot {
  session: string;
  capabilities: Record<string, boolean>;
  status: string;
  blocked: boolean;
  history: ReplayTurn[];
  pending: string | null;
  pending_files: number;
  turn: TurnSnapshot | null;
  offers: OfferItem[];
  revision: number;
  submission: "complete" | "stopped" | "rejected" | "uncertain" | null;
}

export interface BridgeServerOptions {
  owner: OwnerClient;
  port?: number;
  token?: string;
  webDistDir?: string;
  activePollMs?: number;
  idlePollMs?: number;
  keepaliveMs?: number;
  focusTerminal?: (location: NonNullable<DiscoverResult["rex"]>) => Promise<void>;
}

export interface BridgeServer {
  readonly port: number;
  readonly token: string;
  readonly url: string;
  readonly origin: string;
  stop(closeActiveConnections?: boolean): void;
}

function defaultFocusTerminal(location: NonNullable<DiscoverResult["rex"]>): Promise<void> {
  const sessionId = location.session_id;
  const blockId = location.block_id;
  if (!sessionId || !blockId) {
    return Promise.reject(new Error("Rex terminal location unavailable."));
  }
  const args = ["--autostart=false", "--timeout", "3s"];
  if (location.endpoint) {
    args.push("-S", location.endpoint);
  }
  args.push("focus", "-s", sessionId, blockId);
  return new Promise((resolve, reject) => {
    execFile("rex", args, { timeout: 5000 }, (err, _stdout, stderr) => {
      if (err) {
        const detail = stderr?.trim() || err.message;
        reject(new Error(`rex focus failed: ${detail}`));
        return;
      }
      resolve();
    });
  });
}

function securityHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return baseSecurityHeaders(extra, BRIDGE_CSP_HEADER);
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Response {
  return baseJsonResponse(status, body, extraHeaders, BRIDGE_CSP_HEADER);
}

export async function startBridgeServer(options: BridgeServerOptions): Promise<BridgeServer> {
  const owner = options.owner;
  const token = options.token ?? crypto.randomBytes(32).toString("hex");
  const resolveAsset = createAssetResolver(options.webDistDir);
  const activePollMs = options.activePollMs ?? 75;
  const idlePollMs = options.idlePollMs ?? 500;
  const keepaliveMs = options.keepaliveMs ?? 15_000;

  const controller = new OwnerSessionController({
    id: "bridge",
    owner,
    hostLocation: { endpoint: "", host_id: "" },
  });

  try {
    await controller.init();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to discover rat-rex-owner at ${owner.socketPath}: ${msg}`);
  }

  function isApiAuthorized(
    req: Request,
    url: URL,
    allowQueryToken: boolean,
  ): { ok: true } | { ok: false; status: 401 | 403; error: string } {
    return isBridgeApiAuthorized(req, url, token, allowQueryToken);
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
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

      if (pathname === "/api/state" && req.method === "GET") {
        const auth = isApiAuthorized(req, url, false);
        if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });
        try {
          await controller.sync();
        } catch {
          return jsonResponse(503, { error: "Owner unavailable." });
        }
        return jsonResponse(200, controller.snapshot());
      }

      if (pathname === "/api/events" && req.method === "GET") {
        const auth = isApiAuthorized(req, url, true);
        if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });

        return createBridgeSseResponse(req, {
          keepaliveMs,
          sync: () => controller.sync(),
          getSnapshot: () => controller.snapshot(),
          getSignature: stateSignature,
          getPollMs: (snap) => (snap.turn?.active || snap.pending !== null ? activePollMs : idlePollMs),
          subscribe: (fn) => controller.subscribe(fn),
          createDeltaPayload: createChatStateDeltaFormatter,
        });
      }

      if (pathname === "/api/send" && req.method === "POST") {
        const auth = isApiAuthorized(req, url, false);
        if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });

        let payload: Record<string, unknown>;
        try {
          payload = await readJsonBody(req, RICH_REQUEST_LIMIT);
        } catch (err) {
          return jsonResponse(400, { error: err instanceof Error ? err.message : "Invalid body." });
        }
        const res = await controller.send(payload, { requireRevision: true });
        return jsonResponse(res.status, res.body);
      }

      if (pathname === "/api/permission" && req.method === "POST") {
        const auth = isApiAuthorized(req, url, false);
        if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });

        let payload: Record<string, unknown>;
        try {
          payload = await readJsonBody(req, 64 * 1024);
        } catch (err) {
          return jsonResponse(400, { error: err instanceof Error ? err.message : "Invalid body." });
        }
        const res = await controller.permission(payload);
        return jsonResponse(res.status, res.body);
      }

      if (pathname === "/api/stop" && req.method === "POST") {
        const auth = isApiAuthorized(req, url, false);
        if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });

        let payload: Record<string, unknown>;
        try {
          payload = await readJsonBody(req, 64 * 1024);
        } catch (err) {
          return jsonResponse(400, { error: err instanceof Error ? err.message : "Invalid body." });
        }
        const res = await controller.stop(payload);
        return jsonResponse(res.status, res.body);
      }

      if (pathname === "/api/focus" && req.method === "POST") {
        const auth = isApiAuthorized(req, url, false);
        if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });

        const location = controller.rexLocation;
        if (!location?.session_id || !location?.block_id) {
          return jsonResponse(400, { error: "Rex terminal location unavailable." });
        }

        const focusFn = options.focusTerminal ?? defaultFocusTerminal;
        try {
          await focusFn(location);
          return jsonResponse(200, { ok: true });
        } catch (err) {
          return jsonResponse(502, {
            error: err instanceof Error ? err.message : "Failed to focus terminal.",
          });
        }
      }

      if (pathname.startsWith("/api/")) {
        return jsonResponse(404, { error: "Not found." });
      }

      return serveBridgeAsset(req, pathname, url, token, resolveAsset);
    },
  });

  const port = server.port ?? 0;
  const origin = `http://127.0.0.1:${port}`;
  const url = `${origin}/?token=${token}`;

  return {
    port,
    token,
    url,
    origin,
    stop(closeActiveConnections = true) {
      controller.dispose();
      server.stop(closeActiveConnections);
    },
  };
}
