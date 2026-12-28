import fs from "node:fs";
import path from "node:path";
import { GENERATED_ASSETS, type EmbeddedAsset } from "./assets.generated";

export interface ResolvedAsset {
  mime: string;
  body: Uint8Array;
}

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

export function mimeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

function decodeEmbedded(asset: EmbeddedAsset): ResolvedAsset {
  const body =
    asset.encoding === "base64"
      ? new Uint8Array(Buffer.from(asset.content, "base64"))
      : new TextEncoder().encode(asset.content);
  return { mime: asset.mime, body };
}

export function createAssetResolver(webDistDir?: string): (requestPath: string) => ResolvedAsset | null {
  const hasGenerated = Object.keys(GENERATED_ASSETS).length > 0;
  const distRoot = webDistDir
    ? path.resolve(webDistDir)
    : path.resolve(import.meta.dir, "../../rat-chat-web/dist");
  const diskExists = !hasGenerated && fs.existsSync(distRoot) && fs.statSync(distRoot).isDirectory();
  const realDistRoot = diskExists ? fs.realpathSync(distRoot) : distRoot;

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

    if (hasGenerated) {
      const hit = GENERATED_ASSETS[cleanPath] ?? (requestPath === "/" ? GENERATED_ASSETS["/"] : undefined);
      return hit ? decodeEmbedded(hit) : null;
    }

    if (diskExists) {
      const rel = cleanPath.slice(1);
      const fullPath = path.resolve(realDistRoot, rel);
      if (fullPath.startsWith(realDistRoot + path.sep) && fs.existsSync(fullPath)) {
        let realPath: string;
        try {
          realPath = fs.realpathSync(fullPath);
        } catch {
          return null;
        }
        if (realPath.startsWith(realDistRoot + path.sep) && fs.statSync(realPath).isFile()) {
          const bytes = fs.readFileSync(realPath);
          return {
            mime: mimeForPath(realPath),
            body: new Uint8Array(bytes),
          };
        }
      }
      return null;
    }

    if (cleanPath === "/index.html") {
      return {
        mime: "text/html; charset=utf-8",
        body: new TextEncoder().encode(PLACEHOLDER_HTML),
      };
    }

    return null;
  };
}
