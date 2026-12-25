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

/**
 * Whether an SSE stream can take another snapshot. Every snapshot carries the
 * whole history, so queueing them for a client that stopped reading grows
 * memory without limit. Skipping is safe: the next poll sends the latest state.
 */
export function canPushSnapshot(controller: ReadableStreamDefaultController<Uint8Array>): boolean {
  return controller.desiredSize === null || controller.desiredSize > 0;
}
