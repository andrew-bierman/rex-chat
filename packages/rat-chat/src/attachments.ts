import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Attachment shapes the owner accepts on `submit`. The owner decodes these
 * with `deny_unknown_fields` (rust/rat-core/src/wire/content.rs), so each
 * object must carry exactly these keys.
 */
export type OwnerAttachment =
  | { type: "resource_link"; uri: string; name: string; size: number }
  | { type: "resource"; uri: string; text: string }
  | { type: "image"; data: string; mimeType: string };

export type AttachmentConversion =
  | { ok: true; attachments: OwnerAttachment[] }
  | { ok: false; error: string };

// Bytes the owner's file URI parser accepts unescaped, including "/".
const URI_SAFE_ASCII = (() => {
  const table = new Uint8Array(128);
  const safe = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~:@!$&'()*+,;=/";
  for (let i = 0; i < safe.length; i += 1) {
    table[safe.charCodeAt(i)] = 1;
  }
  return table;
})();

const PERCENT_HEX_UPPER = Array.from(
  { length: 256 },
  (_, byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`,
);

const FILE_URI_PREFIX_RE = /^file:\/\//i;

/** Builds a `file://` URI for an absolute path, escaping what the owner would reject. */
export function fileUri(absolutePath: string): string {
  let needsEscape = false;
  for (let i = 0; i < absolutePath.length; i += 1) {
    const code = absolutePath.charCodeAt(i);
    if (code >= 0x80 || URI_SAFE_ASCII[code] === 0) {
      needsEscape = true;
      break;
    }
  }
  if (!needsEscape) return `file://${absolutePath}`;

  const utf8 = Buffer.from(absolutePath, "utf8");
  let out = "file://";
  let plainStart = -1;
  for (let i = 0; i < utf8.length; i += 1) {
    const byte = utf8[i]!;
    if (byte < 0x80 && URI_SAFE_ASCII[byte] === 1) {
      if (plainStart === -1) plainStart = i;
    } else {
      if (plainStart !== -1) {
        out += utf8.toString("latin1", plainStart, i);
        plainStart = -1;
      }
      out += PERCENT_HEX_UPPER[byte]!;
    }
  }
  if (plainStart !== -1) {
    out += utf8.toString("latin1", plainStart, utf8.length);
  }
  return out;
}

export function expandHome(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/")) return path.join(os.homedir(), input.slice(2));
  return input;
}

export interface AttachmentOptions {
  /** Absolute directory that relative file references resolve against. */
  baseDir?: string;
}

/**
 * The working directory the owner recorded in `<stateDir>/launch.json`, or
 * undefined when the file is missing, malformed, or holds no absolute path.
 */
export function readLaunchCwd(stateDir: string): string | undefined {
  try {
    const launch = JSON.parse(fs.readFileSync(path.join(stateDir, "launch.json"), "utf8")) as {
      cwd?: unknown;
    } | null;
    const cwd = launch?.cwd;
    return typeof cwd === "string" && path.isAbsolute(cwd) ? cwd : undefined;
  } catch {
    return undefined;
  }
}

/** Resolves what a user typed as a file reference to an absolute path, or explains why it cannot. */
function resolveReference(typed: string, baseDir?: string): { path: string } | { error: string } {
  const input = typed.trim();
  if (FILE_URI_PREFIX_RE.test(input)) {
    try {
      return { path: path.resolve(fileURLToPath(input)) };
    } catch {
      // Another host or an escaped "/".
      return { error: `File reference is not a valid file URI: ${typed}` };
    }
  }
  const expanded = expandHome(input);
  if (path.isAbsolute(expanded)) return { path: path.resolve(expanded) };
  if (baseDir !== undefined && path.isAbsolute(baseDir)) return { path: path.resolve(baseDir, expanded) };
  return { error: `File reference must be an absolute path: ${typed}` };
}

function convertOne(item: unknown, options: AttachmentOptions): OwnerAttachment | string {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return "Invalid attachment item.";
  }
  const record = item as Record<string, unknown>;

  switch (record.type) {
    // Shapes the web composer sends.
    case "reference": {
      if (typeof record.path !== "string" || record.path.trim().length === 0) {
        return "A file reference needs a path.";
      }
      const reference = resolveReference(record.path, options.baseDir);
      if ("error" in reference) {
        return reference.error;
      }
      const resolved = reference.path;
      let size: number;
      try {
        const stat = fs.statSync(resolved);
        if (!stat.isFile()) {
          return `File reference is not a file: ${record.path}`;
        }
        size = stat.size;
      } catch {
        return `File reference not found: ${record.path}`;
      }
      return { type: "resource_link", uri: fileUri(resolved), name: path.basename(resolved), size };
    }
    case "text": {
      if (typeof record.name !== "string" || typeof record.text !== "string") {
        return "A text attachment needs a name and text.";
      }
      const name = path.basename(record.name.trim());
      if (!name || name === "." || name === "..") {
        return "A text attachment needs a file name.";
      }
      // A browser-picked file has no path, only a name. The owner wants a
      // file URI to label the embedded text, so the name stands in as one.
      return { type: "resource", uri: fileUri(`/${name}`), text: record.text };
    }
    case "image": {
      if (typeof record.data !== "string" || typeof record.mimeType !== "string") {
        return "An image attachment needs data and mimeType.";
      }
      return { type: "image", data: record.data, mimeType: record.mimeType };
    }
    // Shapes already in the owner's form, as the Swift client sends them.
    case "resource_link": {
      if (
        typeof record.uri !== "string" ||
        typeof record.name !== "string" ||
        typeof record.size !== "number" ||
        !Number.isSafeInteger(record.size) ||
        record.size < 0
      ) {
        return "A resource_link attachment needs uri, name and size.";
      }
      return { type: "resource_link", uri: record.uri, name: record.name, size: record.size };
    }
    case "resource": {
      if (typeof record.uri !== "string" || typeof record.text !== "string") {
        return "A resource attachment needs uri and text.";
      }
      return { type: "resource", uri: record.uri, text: record.text };
    }
    default:
      return `Unsupported attachment type: ${typeof record.type === "string" ? record.type : "(missing)"}`;
  }
}

/**
 * Converts attachments from a client into the owner's wire form.
 *
 * The web composer sends `{type:"reference",path}` and `{type:"text",name,text}`;
 * the owner only knows `resource_link`, `resource` and `image`. Passing the
 * composer shapes through unconverted makes the owner fail to decode the
 * request, and that failure reads as an unconfirmed send that blocks the session.
 *
 * A relative reference resolves against `options.baseDir`; without one it is refused.
 */
function isAttachmentWellFormed(att: OwnerAttachment): boolean {
  switch (att.type) {
    case "resource_link":
      return att.uri.isWellFormed() && att.name.isWellFormed();
    case "resource":
      return att.uri.isWellFormed() && att.text.isWellFormed();
    case "image":
      return att.data.isWellFormed() && att.mimeType.isWellFormed();
  }
}

export function toOwnerAttachments(items: unknown[], options: AttachmentOptions = {}): AttachmentConversion {
  const attachments: OwnerAttachment[] = [];
  for (const item of items) {
    const converted = convertOne(item, options);
    if (typeof converted === "string") {
      return { ok: false, error: converted };
    }
    // Lone surrogates have no UTF-8 form, so the owner could not decode them.
    if (!isAttachmentWellFormed(converted)) {
      return { ok: false, error: "Attachment contains invalid Unicode text." };
    }
    attachments.push(converted);
  }
  return { ok: true, attachments };
}
