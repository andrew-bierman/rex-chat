import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { createAssetResolver } from "./assets";
import {
  BRIDGE_CSP_HEADER,
  canPushSnapshot,
  jsonResponse as baseJsonResponse,
  parseCookies,
  parseRequestUrl,
  readJsonBody,
  securityHeaders as baseSecurityHeaders,
} from "./http";
import { OwnerClient, RICH_REQUEST_LIMIT, type DiscoverResult, type ReplayTurn, type TurnSnapshot } from "./owner";
import { timingSafeEqualStr } from "./service-auth";
import { OwnerSessionController, stateSignature } from "./session-controller";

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
    const headerToken = req.headers.get("x-rat-token");
    const panelHeader = req.headers.get("x-rat-panel");
    const queryToken = allowQueryToken ? url.searchParams.get("token") : null;
    const cookies = parseCookies(req.headers.get("cookie"));
    const cookieToken = cookies.rat_panel ?? null;

    if (allowQueryToken && queryToken !== null) {
      if (!timingSafeEqualStr(queryToken, token)) {
        return { ok: false, status: 401, error: "Invalid token." };
      }
      return { ok: true };
    }

    const tokenCandidate = headerToken ?? cookieToken;
    if (!tokenCandidate || !timingSafeEqualStr(tokenCandidate, token)) {
      return { ok: false, status: 401, error: "Missing or invalid X-Rat-Token." };
    }
    if (!allowQueryToken && panelHeader !== "1") {
      return { ok: false, status: 403, error: "Missing X-Rat-Panel header." };
    }
    return { ok: true };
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

        unsubscribe = controller.subscribe(onNotify);
        req.signal.addEventListener("abort", cleanup);

        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(streamController) {
            let lastSig = "";

            const pushSnapshot = () => {
              if (closed || !canPushSnapshot(streamController)) return;
              const snap = controller.snapshot();
              const sig = stateSignature(snap);
              if (sig !== lastSig) {
                lastSig = sig;
                streamController.enqueue(encoder.encode(`data: ${JSON.stringify(snap)}\n\n`));
              }
            };

            keepaliveTimer = setInterval(() => {
              if (closed) return;
              try {
                streamController.enqueue(encoder.encode(": keepalive\n\n"));
              } catch {
                cleanup();
              }
            }, keepaliveMs);

            const loop = async () => {
              while (!closed) {
                try {
                  await controller.sync();
                } catch {
                  // Keep the stream alive. A lost owner changes the state too,
                  // so the client still needs the snapshot below.
                }
                pushSnapshot();
                if (closed) break;
                const snap = controller.snapshot();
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
                streamController.close();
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

      // Static asset serving (GET/HEAD)
      if (req.method !== "GET" && req.method !== "HEAD") {
        return new Response("Method Not Allowed", { status: 405, headers: securityHeaders() });
      }

      if (pathname === "/") {
        const queryToken = url.searchParams.get("token");
        const headerToken = req.headers.get("x-rat-token");
        const cookies = parseCookies(req.headers.get("cookie"));
        const cookieToken = cookies.rat_panel ?? null;
        const provided = queryToken ?? headerToken ?? cookieToken;
        if (!provided || !timingSafeEqualStr(provided, token)) {
          return new Response("Unauthorized", { status: 401, headers: securityHeaders() });
        }
        const asset = resolveAsset("/");
        if (!asset) {
          return new Response("Not Found", { status: 404, headers: securityHeaders() });
        }
        const headers = securityHeaders({
          "Content-Type": asset.mime,
          "Set-Cookie": `rat_panel=${token}; Path=/; HttpOnly; SameSite=Strict`,
        });
        return new Response(req.method === "HEAD" ? null : (asset.body as BodyInit), { status: 200, headers });
      }

      if (pathname === "/favicon.ico") {
        return new Response(null, { status: 204, headers: securityHeaders() });
      }

      const asset = resolveAsset(pathname);
      if (!asset) {
        return new Response("Not Found", { status: 404, headers: securityHeaders() });
      }
      return new Response(req.method === "HEAD" ? null : (asset.body as BodyInit), {
        status: 200,
        headers: securityHeaders({ "Content-Type": asset.mime }),
      });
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
