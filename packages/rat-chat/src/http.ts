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
  extra: Record<string, string> = {},
  csp?: string,
): Record<string, string> {
  return {
    "Cache-Control": "no-store",
    ...(csp ? { "Content-Security-Policy": csp } : {}),
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    ...extra,
  };
}

export function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
  csp?: string,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: securityHeaders(
      {
        "Content-Type": "application/json; charset=utf-8",
        ...extraHeaders,
      },
      csp,
    ),
  });
}

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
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
  const parsed = JSON.parse(new TextDecoder().decode(buf)) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected JSON object.");
  }
  return parsed as Record<string, unknown>;
}
