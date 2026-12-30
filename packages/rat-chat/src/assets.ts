import fs from "node:fs";
import path from "node:path";
import { GENERATED_ASSETS, type EmbeddedAsset } from "./assets.generated";

export interface ResolvedAsset {
  mime: string;
  body: Uint8Array;
}

interface DiskCacheEntry {
  realPath: string;
  mtimeMs: number;
  size: number;
  asset: ResolvedAsset;
}

const MAX_DISK_CACHE_ENTRIES = 64;
const TEXT_ENCODER = new TextEncoder();

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
};

const PLACEHOLDER_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Rat Chat</title>
</head>
<body>
  <div id="root">Rat Chat Web UI not built yet.</div>
</body>
</html>
`;

const PLACEHOLDER_ASSET: ResolvedAsset = {
  mime: "text/html; charset=utf-8",
  body: TEXT_ENCODER.encode(PLACEHOLDER_HTML),
};

export function mimeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

function decodeEmbedded(asset: EmbeddedAsset): ResolvedAsset {
  const body =
    asset.encoding === "base64"
      ? new Uint8Array(Buffer.from(asset.content, "base64"))
      : TEXT_ENCODER.encode(asset.content);
  return { mime: asset.mime, body };
}

export function createAssetResolver(
  webDistDir?: string,
  embeddedAssets: Record<string, EmbeddedAsset> = GENERATED_ASSETS,
): (requestPath: string) => ResolvedAsset | null {
  const hasGenerated = Object.keys(embeddedAssets).length > 0;
  const embeddedCache = hasGenerated ? new Map<string, ResolvedAsset>() : null;
  const distRoot = webDistDir
    ? path.resolve(webDistDir)
    : path.resolve(import.meta.dir, "../../rat-chat-web/dist");
  const diskExists = !hasGenerated && fs.existsSync(distRoot) && fs.statSync(distRoot).isDirectory();
  const realDistRoot = diskExists ? fs.realpathSync(distRoot) : distRoot;
  const distRootPrefix = realDistRoot.endsWith(path.sep) ? realDistRoot : realDistRoot + path.sep;
  const diskCache = diskExists ? new Map<string, DiskCacheEntry>() : null;

  return (requestPath: string): ResolvedAsset | null => {
    const cleanPath = requestPath === "/" ? "/index.html" : requestPath;
    if (
      !cleanPath.startsWith("/") ||
      cleanPath.includes("..") ||
      cleanPath.includes("\\") ||
      cleanPath.includes("\0")
    ) {
      return null;
    }

    if (hasGenerated && embeddedCache) {
      const cacheKey =
        cleanPath in embeddedAssets ? cleanPath : requestPath === "/" && "/" in embeddedAssets ? "/" : null;
      if (!cacheKey) return null;
      const cached = embeddedCache.get(cacheKey);
      if (cached) return cached;
      const decoded = decodeEmbedded(embeddedAssets[cacheKey]);
      embeddedCache.set(cacheKey, decoded);
      return decoded;
    }

    if (diskExists && diskCache) {
      const rel = cleanPath.slice(1);
      const fullPath = path.resolve(realDistRoot, rel);
      if (!fullPath.startsWith(distRootPrefix)) {
        return null;
      }
      let realPath: string;
      let stat: fs.Stats;
      try {
        realPath = fs.realpathSync(fullPath);
        if (!realPath.startsWith(distRootPrefix)) {
          diskCache.delete(cleanPath);
          return null;
        }
        stat = fs.statSync(realPath);
      } catch {
        diskCache.delete(cleanPath);
        return null;
      }
      if (!stat.isFile()) {
        diskCache.delete(cleanPath);
        return null;
      }

      const cached = diskCache.get(cleanPath);
      if (
        cached &&
        cached.realPath === realPath &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.size === stat.size
      ) {
        // Refresh LRU order
        diskCache.delete(cleanPath);
        diskCache.set(cleanPath, cached);
        return cached.asset;
      }

      const bytes = fs.readFileSync(realPath);
      const asset: ResolvedAsset = {
        mime: mimeForPath(realPath),
        body: new Uint8Array(bytes),
      };
      if (diskCache.size >= MAX_DISK_CACHE_ENTRIES) {
        const oldest = diskCache.keys().next().value;
        if (oldest !== undefined) diskCache.delete(oldest);
      }
      diskCache.set(cleanPath, {
        realPath,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        asset,
      });
      return asset;
    }

    if (cleanPath === "/index.html") {
      return PLACEHOLDER_ASSET;
    }

    return null;
  };
}
