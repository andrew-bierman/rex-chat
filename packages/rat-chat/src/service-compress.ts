import { promisify } from "node:util";
import zlib from "node:zlib";

const gzip = promisify(zlib.gzip);

/** A smaller body fits in one network packet either way, so compressing it saves nothing. */
export const MIN_COMPRESS_BYTES = 1_400;

/** The fastest level. On a long history, level 3 takes over twice the time to save a further sixth. */
const GZIP_LEVEL = 1;

/** Whether an `Accept-Encoding` header allows gzip. An exact entry overrides `*`. */
export function acceptsGzip(header: string | null): boolean {
  if (!header) return false;
  let wildcard = false;
  for (const entry of header.split(",")) {
    const [coding, ...params] = entry.split(";").map((part) => part.trim().toLowerCase());
    if (coding !== "gzip" && coding !== "x-gzip" && coding !== "*") continue;
    const weight = params.find((param) => param.startsWith("q="));
    const allowed = weight === undefined || Number(weight.slice(2)) > 0;
    if (coding !== "*") return allowed;
    wildcard = allowed;
  }
  return wildcard;
}

/**
 * Compresses a JSON response for a client that accepts gzip. Most of them carry
 * the whole history, which is slow to load over a phone connection.
 *
 * Event streams pass through untouched: a client must see each event at once,
 * and not every one decodes a compressed stream as it arrives.
 */
export async function compressResponse(req: Request, res: Response): Promise<Response> {
  if (!res.headers.get("content-type")?.startsWith("application/json")) return res;
  res.headers.append("Vary", "Accept-Encoding");
  if (!acceptsGzip(req.headers.get("accept-encoding"))) return res;

  const init = { status: res.status, headers: res.headers };
  const body = new Uint8Array(await res.arrayBuffer());
  if (body.byteLength < MIN_COMPRESS_BYTES) return new Response(body, init);
  // Runs on the thread pool, so a long history does not hold up live streams.
  const packed = await gzip(body, { level: GZIP_LEVEL }).catch(() => null);
  if (!packed || packed.byteLength >= body.byteLength) return new Response(body, init);
  init.headers.set("Content-Encoding", "gzip");
  return new Response(packed, init);
}

/** Wraps a request handler so that every response it returns goes through `compressResponse`. */
export function withCompression(
  handler: (req: Request) => Promise<Response>,
): (req: Request) => Promise<Response> {
  return async (req) => compressResponse(req, await handler(req));
}
