import type { ResolvedAsset } from "./assets";
import { timingSafeEqualStr } from "./service-auth";

const TEXT_DECODER = new TextDecoder();
const TEXT_ENCODER = new TextEncoder();
const KEEPALIVE_FRAME = TEXT_ENCODER.encode(": keepalive\n\n");

/**
 * Parses the request URL, or returns null when the client sent a Host header
 * that does not form one. Bun derives `req.url` from Host, so parsing can throw
 * before any authentication has run.
 */
export function parseRequestUrl(req: Request): URL | null {
  try {
    return new URL(req.url);
  } catch {
    return null;
  }
}

export const BRIDGE_CSP_HEADER =
  "default-src 'self'; img-src 'self' data:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'";

export function securityHeaders(
  extra?: Record<string, string>,
  csp?: string,
): Record<string, string> {
  const base: Record<string, string> = {
    "Cache-Control": "no-store",
    ...(csp ? { "Content-Security-Policy": csp } : {}),
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  };
  return extra ? Object.assign(base, extra) : base;
}

export function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
  csp?: string,
): Response {
  const headers = securityHeaders(undefined, csp);
  headers["Content-Type"] = "application/json; charset=utf-8";
  if (extraHeaders) {
    Object.assign(headers, extraHeaders);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function isCookieSpace(code: number): boolean {
  return code === 32 || code === 9 || (code >= 10 && code <= 13);
}

function trimSlice(str: string, start: number, end: number): string {
  while (start < end && isCookieSpace(str.charCodeAt(start))) start += 1;
  while (end > start && isCookieSpace(str.charCodeAt(end - 1))) end -= 1;
  return str.slice(start, end);
}

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  const len = header.length;
  let pos = 0;
  while (pos < len) {
    const semi = header.indexOf(";", pos);
    const end = semi === -1 ? len : semi;
    const eq = header.indexOf("=", pos);
    if (eq > pos && eq < end) {
      const key = trimSlice(header, pos, eq);
      if (key !== "") {
        out[key] = trimSlice(header, eq + 1, end);
      }
    }
    pos = semi === -1 ? len : semi + 1;
  }
  return out;
}

/**
 * Extracts a single cookie value without allocating a key/value map or `.split(";")` array.
 * Later duplicate cookies win, matching `parseCookies`.
 */
export function readCookie(header: string | null, targetName: string): string | null {
  if (!header) return null;
  const len = header.length;
  const targetLen = targetName.length;
  let found: string | null = null;
  let pos = 0;
  while (pos < len) {
    const semi = header.indexOf(";", pos);
    const end = semi === -1 ? len : semi;
    const eq = header.indexOf("=", pos);
    if (eq > pos && eq < end) {
      let kStart = pos;
      let kEnd = eq;
      while (kStart < kEnd && isCookieSpace(header.charCodeAt(kStart))) kStart += 1;
      while (kEnd > kStart && isCookieSpace(header.charCodeAt(kEnd - 1))) kEnd -= 1;
      if (kEnd - kStart === targetLen && header.startsWith(targetName, kStart)) {
        found = trimSlice(header, eq + 1, end);
      }
    }
    pos = semi === -1 ? len : semi + 1;
  }
  return found;
}

/**
 * Whether an SSE stream can take another snapshot. Every snapshot carries the
 * whole history, so queueing them for a client that stopped reading grows
 * memory without limit. Skipping is safe: the next poll sends the latest state.
 */
export function canPushSnapshot(controller: ReadableStreamDefaultController<Uint8Array>): boolean {
  return controller.desiredSize === null || controller.desiredSize > 0;
}

export async function readJsonBody(req: Request, maxBytes: number): Promise<Record<string, unknown>> {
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
  const parsed = JSON.parse(TEXT_DECODER.decode(buf)) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected JSON object.");
  }
  return parsed as Record<string, unknown>;
}

export function isBridgeApiAuthorized(
  req: Request,
  url: URL,
  token: string,
  allowQueryToken: boolean,
): { ok: true } | { ok: false; status: 401 | 403; error: string } {
  if (allowQueryToken) {
    const queryToken = url.searchParams.get("token");
    if (queryToken !== null) {
      if (!timingSafeEqualStr(queryToken, token)) {
        return { ok: false, status: 401, error: "Invalid token." };
      }
      return { ok: true };
    }
  }

  const headerToken = req.headers.get("x-rat-token");
  const tokenCandidate = headerToken ?? readCookie(req.headers.get("cookie"), "rat_panel");
  if (!tokenCandidate || !timingSafeEqualStr(tokenCandidate, token)) {
    return { ok: false, status: 401, error: "Missing or invalid X-Rat-Token." };
  }
  if (!allowQueryToken && req.headers.get("x-rat-panel") !== "1") {
    return { ok: false, status: 403, error: "Missing X-Rat-Panel header." };
  }
  return { ok: true };
}

export function serveBridgeAsset(
  req: Request,
  pathname: string,
  url: URL,
  token: string,
  resolveAsset: (requestPath: string) => ResolvedAsset | null,
): Response {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: securityHeaders(undefined, BRIDGE_CSP_HEADER),
    });
  }

  if (pathname === "/favicon.ico") {
    return new Response(null, {
      status: 204,
      headers: securityHeaders(undefined, BRIDGE_CSP_HEADER),
    });
  }

  if (pathname === "/") {
    const provided =
      url.searchParams.get("token") ??
      req.headers.get("x-rat-token") ??
      readCookie(req.headers.get("cookie"), "rat_panel");
    if (!provided || !timingSafeEqualStr(provided, token)) {
      return new Response("Unauthorized", {
        status: 401,
        headers: securityHeaders(undefined, BRIDGE_CSP_HEADER),
      });
    }
    const asset = resolveAsset("/");
    if (!asset) {
      return new Response("Not Found", {
        status: 404,
        headers: securityHeaders(undefined, BRIDGE_CSP_HEADER),
      });
    }
    const headers = securityHeaders(
      {
        "Content-Type": asset.mime,
        "Set-Cookie": `rat_panel=${token}; Path=/; HttpOnly; SameSite=Strict`,
      },
      BRIDGE_CSP_HEADER,
    );
    return new Response(req.method === "HEAD" ? null : (asset.body as BodyInit), { status: 200, headers });
  }

  const asset = resolveAsset(pathname);
  if (!asset) {
    return new Response("Not Found", {
      status: 404,
      headers: securityHeaders(undefined, BRIDGE_CSP_HEADER),
    });
  }
  return new Response(req.method === "HEAD" ? null : (asset.body as BodyInit), {
    status: 200,
    headers: securityHeaders({ "Content-Type": asset.mime }, BRIDGE_CSP_HEADER),
  });
}

export interface BridgeSseOptions<T> {
  keepaliveMs: number;
  sync: () => Promise<void>;
  getSnapshot: () => T;
  getSignature: (snap: T) => string;
  getPollMs: (snap: T) => number;
  subscribe: (fn: () => void) => () => void;
  /** Optional per-connection delta formatter for SSE frames. */
  createDeltaPayload?: () => (snap: T) => unknown;
}

export function createBridgeSseResponse<T>(req: Request, options: BridgeSseOptions<T>): Response {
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

  unsubscribe = options.subscribe(onNotify);
  req.signal.addEventListener("abort", cleanup);

  const stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      let lastSig = "";
      const formatPayload = options.createDeltaPayload ? options.createDeltaPayload() : (s: T) => s;

      const pushSnapshot = () => {
        if (closed || !canPushSnapshot(streamController)) return;
        const snap = options.getSnapshot();
        const sig = options.getSignature(snap);
        if (sig !== lastSig) {
          lastSig = sig;
          streamController.enqueue(TEXT_ENCODER.encode(`data: ${JSON.stringify(formatPayload(snap))}\n\n`));
        }
      };

      keepaliveTimer = setInterval(() => {
        if (closed) return;
        try {
          streamController.enqueue(KEEPALIVE_FRAME);
        } catch {
          cleanup();
        }
      }, options.keepaliveMs);

      const loop = async () => {
        while (!closed) {
          try {
            await options.sync();
          } catch {
            // Keep the stream alive across transient poll failures.
          }
          pushSnapshot();
          if (closed) break;
          const delay = options.getPollMs(options.getSnapshot());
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
    headers: securityHeaders(
      {
        "Content-Type": "text/event-stream; charset=utf-8",
        Connection: "keep-alive",
      },
      BRIDGE_CSP_HEADER,
    ),
  });
}
