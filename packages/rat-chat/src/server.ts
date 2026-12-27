import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { createAssetResolver } from "./assets";
import { toOwnerAttachments } from "./attachments";
import { canPushSnapshot, parseRequestUrl } from "./http";
import {
  ACTION_UNCONFIRMED_STATUS,
  DISCONNECTED_STATUS,
  EARLY_HISTORY_TIMEOUT_MS,
  PRE_SEND_ERRORS,
  endDisconnectedTurn,
  promptTextError,
  settledStatus,
  undeliveredReason,
} from "./session-controller";
import {
  OwnerClient,
  OwnerError,
  RICH_REQUEST_LIMIT,
  type DiscoverResult,
  type TurnSnapshot,
  type ReplayTurn,
} from "./owner";

const CSP_HEADER =
  "default-src 'self'; img-src 'self' data:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'";

const PERMISSION_LABELS: Record<string, string> = {
  allow_once: "Allow once",
  allow_always: "Always allow",
  reject_once: "Reject once",
  reject_always: "Always reject",
};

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

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = v;
  }
  return out;
}

function buildOffers(turn: TurnSnapshot | null): OfferItem[] {
  if (!turn || !turn.active || turn.stopping) return [];
  const offers: OfferItem[] = [];
  for (const perm of turn.permissions ?? []) {
    const title = perm.tool_call?.title ?? "Tool permission";
    for (const opt of perm.options ?? []) {
      const label = PERMISSION_LABELS[opt.kind] ?? opt.name ?? opt.kind;
      offers.push({
        turn_id: turn.id,
        permission_id: perm.permission_id,
        option_id: opt.optionId,
        label,
        kind: opt.kind,
        title,
      });
    }
  }
  return offers;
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
  return {
    "Cache-Control": "no-store",
    "Content-Security-Policy": CSP_HEADER,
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

function stateSignature(snap: ChatStateSnapshot): string {
  const turnKey = snap.turn
    ? `${snap.turn.id}:${snap.turn.active}:${snap.turn.stopping}:${snap.turn.cursor}:${snap.turn.stop_reason ?? ""}:${snap.turn.error ?? ""}:${snap.turn.events?.length ?? 0}`
    : "null";
  const offerKey = snap.offers.map((o) => `${o.turn_id}:${o.permission_id}:${o.option_id}`).join(",");
  return `${snap.revision}|${snap.status}|${snap.blocked}|${snap.pending ?? ""}|${snap.pending_files}|${snap.submission ?? ""}|${snap.history.length}|${turnKey}|${offerKey}`;
}

export async function startBridgeServer(options: BridgeServerOptions): Promise<BridgeServer> {
  const owner = options.owner;
  const token = options.token ?? crypto.randomBytes(32).toString("hex");
  const resolveAsset = createAssetResolver(options.webDistDir);
  const activePollMs = options.activePollMs ?? 75;
  const idlePollMs = options.idlePollMs ?? 500;
  const keepaliveMs = options.keepaliveMs ?? 15_000;

  let discovery: DiscoverResult;
  try {
    discovery = await owner.discover();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to discover rat-rex-owner at ${owner.socketPath}: ${msg}`);
  }

  let history: ReplayTurn[] = [];
  let historyCursor = 0;
  let turn: TurnSnapshot | null = null;
  let status = "Ready";
  let blocked = false;
  let pending: string | null = null;
  let pendingFiles = 0;
  let revision = 0;
  let submission: ChatStateSnapshot["submission"] = null;
  let replayNeeded = true;
  let historyLoaded = false;
  let earlyHistoryTurn: string | null = null;
  let disconnected = false;
  const controlsSent = new Set<string>();
  const listeners = new Set<() => void>();

  function notifyListeners(): void {
    for (const fn of listeners) {
      fn();
    }
  }

  function snapshot(): ChatStateSnapshot {
    return {
      session: discovery.acp_session_id ?? "",
      capabilities: discovery.prompt_capabilities ?? {},
      status,
      blocked,
      history,
      pending,
      pending_files: pending !== null ? pendingFiles : 0,
      turn,
      offers: buildOffers(turn),
      revision,
      submission,
    };
  }

  async function loadHistory(options: { timeoutMs?: number } = {}): Promise<void> {
    let more = true;
    while (more) {
      const replay = await owner.replay(historyCursor, options);
      const turns = Array.isArray(replay.turns) ? replay.turns : [];
      if (replay.cursor !== historyCursor + turns.length) {
        throw new OwnerError("Invalid replay cursor from owner.", "protocol");
      }
      if (turns.length > 0) {
        history = [...history, ...turns];
      }
      historyCursor = replay.cursor;
      more = Boolean(replay.more);
    }
    historyLoaded = true;
  }

  let syncInFlight: Promise<void> | null = null;

  async function syncFromOwner(): Promise<void> {
    if (syncInFlight) return syncInFlight;
    syncInFlight = (async () => {
      try {
        if (disconnected) {
          discovery = await owner.discover();
          // A new owner process reopened the journal, which it only does when
          // no prompt is left unresolved. The old uncertainty is settled.
          disconnected = false;
          blocked = false;
          replayNeeded = true;
          status = "Ready";
        }
        const previous = turn;
        const eventsRes = await owner.events(undefined, 0);
        const nextTurn = eventsRes.turn;
        const beforeKey = previous ? `${previous.id}:${previous.active}` : "null";
        const afterKey = nextTurn ? `${nextTurn.id}:${nextTurn.active}` : "null";
        turn = nextTurn;
        if (beforeKey !== afterKey) {
          replayNeeded = true;
          if (nextTurn?.stop_reason === "cancelled") {
            status = "Stopped";
          } else if (status === "Stopped" && nextTurn && pending === null) {
            // Another client moved the session on since that stop.
            status = nextTurn.active ? "Working…" : "Turn complete";
          }
        }
        status = settledStatus(status, nextTurn);
        if (replayNeeded && pending === null && !(turn && turn.active)) {
          await loadHistory();
          replayNeeded = false;
        } else if (turn?.active && !historyLoaded && earlyHistoryTurn !== turn.id) {
          // Opened while a turn is running, which can take an hour. Show the
          // earlier turns now; try once per turn, and never fail the sync.
          earlyHistoryTurn = turn.id;
          await loadHistory({ timeoutMs: EARLY_HISTORY_TIMEOUT_MS }).catch(() => {});
        }
      } catch (err) {
        if (err instanceof OwnerError && err.gone && !disconnected) {
          disconnected = true;
          turn = endDisconnectedTurn(turn);
          status = DISCONNECTED_STATUS;
        }
        throw err;
      } finally {
        syncInFlight = null;
      }
    })();
    return syncInFlight;
  }

  // Initial replay sync
  await syncFromOwner().catch(() => {
    // Allow server to start even if initial events/replay has a transient issue
  });

  function isApiAuthorized(req: Request, url: URL, allowQueryToken: boolean): { ok: true } | { ok: false; status: 401 | 403; error: string } {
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
          await syncFromOwner();
        } catch {
          return jsonResponse(503, { error: "Owner unavailable." });
        }
        return jsonResponse(200, snapshot());
      }

      if (pathname === "/api/events" && req.method === "GET") {
        const auth = isApiAuthorized(req, url, true);
        if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });

        let closed = false;
        let pollTimer: ReturnType<typeof setTimeout> | null = null;
        let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
        let wakeResolve: (() => void) | null = null;

        const cleanup = () => {
          if (closed) return;
          closed = true;
          if (pollTimer) clearTimeout(pollTimer);
          if (keepaliveTimer) clearInterval(keepaliveTimer);
          listeners.delete(onNotify);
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

        listeners.add(onNotify);
        req.signal.addEventListener("abort", cleanup);

        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            let lastSig = "";

            const pushSnapshot = () => {
              if (closed || !canPushSnapshot(controller)) return;
              const snap = snapshot();
              const sig = stateSignature(snap);
              if (sig !== lastSig) {
                lastSig = sig;
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(snap)}\n\n`));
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
                  await syncFromOwner();
                } catch {
                  // Keep the stream alive. A lost owner changes the state too,
                  // so the client still needs the snapshot below.
                }
                pushSnapshot();
                if (closed) break;
                const delay = turn?.active || pending !== null ? activePollMs : idlePollMs;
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

      if (pathname === "/api/send" && req.method === "POST") {
        const auth = isApiAuthorized(req, url, false);
        if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });

        let payload: Record<string, unknown>;
        try {
          payload = await readJsonBody(req, RICH_REQUEST_LIMIT);
        } catch (err) {
          return jsonResponse(400, { error: err instanceof Error ? err.message : "Invalid body." });
        }

        if (typeof payload.revision !== "number" || !Number.isInteger(payload.revision) || payload.revision !== revision) {
          return jsonResponse(409, { error: "The view changed. Check the chat before trying again." });
        }

        const text = payload.text;
        const attachments = payload.attachments;
        const textError = promptTextError(text);
        if (typeof text !== "string" || textError !== null) {
          return jsonResponse(400, { error: textError });
        }
        if (attachments !== undefined && !Array.isArray(attachments)) {
          return jsonResponse(400, { error: "Attachments must be an array." });
        }
        const attachmentList = attachments ?? [];
        if (attachmentList.length > 8) {
          return jsonResponse(400, { error: "Attach at most 8 items." });
        }
        const converted = toOwnerAttachments(attachmentList);
        if (!converted.ok) {
          return jsonResponse(400, { error: converted.error });
        }
        if (text.trim().length === 0 && attachmentList.length === 0) {
          return jsonResponse(400, { error: "Enter a message or attach a file." });
        }

        try {
          await syncFromOwner();
        } catch {
          return jsonResponse(503, { error: "Owner unavailable." });
        }

        if (blocked || pending !== null || (turn && turn.active)) {
          return jsonResponse(409, {
            error: "The owner is busy or the previous send is unconfirmed.",
          });
        }

        pending = text;
        pendingFiles = attachmentList.length;
        submission = null;
        status = "Sending…";
        revision += 1;
        notifyListeners();

        // Dispatch owner.submit in background so SSE stays unblocked
        void owner
          .submit(text, converted.attachments.length > 0 ? converted.attachments : undefined)
          .then(
            async (envelope) => {
              pending = null;
              pendingFiles = 0;
              replayNeeded = true;
              if (envelope.result && typeof envelope.result.cursor === "number") {
                submission = "complete";
                status = "Turn complete";
              } else if (envelope.error === "ACP turn cancelled") {
                submission = "stopped";
                status = "Stopped";
              } else if (typeof envelope.error === "string" && PRE_SEND_ERRORS.has(envelope.error)) {
                submission = "rejected";
                status = envelope.error;
              } else {
                submission = "uncertain";
                blocked = true;
                status = "Send unconfirmed. Check replay before reopening to send.";
              }
              revision += 1;
              await syncFromOwner().catch(() => {});
              notifyListeners();
            },
            async (err: unknown) => {
              const undelivered = undeliveredReason(err);
              pending = null;
              pendingFiles = 0;
              replayNeeded = true;
              submission = undelivered !== null ? "rejected" : "uncertain";
              blocked = undelivered === null;
              status = undelivered ?? "Send unconfirmed. Check replay before reopening to send.";
              revision += 1;
              await syncFromOwner().catch(() => {});
              notifyListeners();
            },
          );

        return jsonResponse(202, snapshot());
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

        if (typeof payload.revision !== "number" || !Number.isInteger(payload.revision) || payload.revision !== revision) {
          return jsonResponse(409, { error: "The view changed. Check the chat before trying again." });
        }

        const turnId = payload.turn_id;
        const permissionId = payload.permission_id;
        const optionId = payload.option_id;
        if (
          typeof turnId !== "string" ||
          typeof permissionId !== "number" ||
          !Number.isInteger(permissionId) ||
          typeof optionId !== "string"
        ) {
          return jsonResponse(400, { error: "Invalid permission payload." });
        }

        try {
          await syncFromOwner();
        } catch {
          return jsonResponse(503, { error: "Owner unavailable." });
        }

        if (!turn || !turn.active || turn.stopping || turn.id !== turnId) {
          return jsonResponse(409, { error: "That turn is no longer active." });
        }

        const offers = buildOffers(turn);
        const validOffer = offers.find(
          (o) => o.turn_id === turnId && o.permission_id === permissionId && o.option_id === optionId,
        );
        if (!validOffer) {
          return jsonResponse(409, { error: "That permission option is no longer offered." });
        }

        const controlKey = `${turnId}:${permissionId}`;
        if (controlsSent.has(controlKey)) {
          return jsonResponse(409, { error: "That action was already attempted." });
        }
        controlsSent.add(controlKey);

        try {
          const envelope = await owner.selectPermission(turnId, permissionId, optionId);
          if (envelope.result?.queued) {
            status = "Permission response queued";
          } else {
            controlsSent.delete(controlKey);
            status = ACTION_UNCONFIRMED_STATUS;
          }
        } catch {
          // Retrying is safe: the owner drops a permission once it is answered
          // and refuses a second stop.
          controlsSent.delete(controlKey);
          status = ACTION_UNCONFIRMED_STATUS;
        }
        // Report the turn as the owner now sees it, without the answered offer.
        await syncFromOwner().catch(() => {});
        revision += 1;
        notifyListeners();
        return jsonResponse(202, snapshot());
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

        if (typeof payload.revision !== "number" || !Number.isInteger(payload.revision) || payload.revision !== revision) {
          return jsonResponse(409, { error: "The view changed. Check the chat before trying again." });
        }

        const turnId = payload.turn_id;
        if (typeof turnId !== "string" || !turnId) {
          return jsonResponse(400, { error: "Invalid turn_id." });
        }

        try {
          await syncFromOwner();
        } catch {
          return jsonResponse(503, { error: "Owner unavailable." });
        }

        if (!turn || !turn.active || turn.stopping || turn.id !== turnId) {
          return jsonResponse(409, { error: "That turn is no longer active." });
        }

        const controlKey = `${turnId}:stop`;
        if (controlsSent.has(controlKey)) {
          return jsonResponse(409, { error: "That action was already attempted." });
        }
        controlsSent.add(controlKey);

        try {
          const envelope = await owner.stop(turnId);
          if (envelope.result?.queued) {
            status = "Stop requested";
          } else {
            controlsSent.delete(controlKey);
            status = ACTION_UNCONFIRMED_STATUS;
          }
        } catch {
          // Retrying is safe: the owner drops a permission once it is answered
          // and refuses a second stop.
          controlsSent.delete(controlKey);
          status = ACTION_UNCONFIRMED_STATUS;
        }
        // Report the turn as the owner now sees it, without the answered offer.
        await syncFromOwner().catch(() => {});
        revision += 1;
        notifyListeners();
        return jsonResponse(202, snapshot());
      }

      if (pathname === "/api/focus" && req.method === "POST") {
        const auth = isApiAuthorized(req, url, false);
        if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });

        const location = discovery.rex;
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
      for (const fn of listeners) {
        fn();
      }
      server.stop(closeActiveConnections);
    },
  };
}
