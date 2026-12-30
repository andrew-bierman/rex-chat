import type { Capabilities } from "@/api/types";

const TEXT_EXT_RE = /\.(txt|md|csv|json|log)$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g)$/i;
const DRAFT_HINT_MIN_CHARS = 120;

export function classifyAttachmentFile(
  file: Pick<File, "name" | "type">,
  caps: Capabilities,
): "image" | "text" | null {
  const mime = (file.type || "").toLowerCase();
  if (caps.image && (mime === "image/png" || mime === "image/jpeg" || (!mime && IMAGE_EXT_RE.test(file.name)))) {
    return "image";
  }
  if (caps.embeddedContext && TEXT_EXT_RE.test(file.name)) {
    return "text";
  }
  return null;
}

export interface ClipboardItemLike {
  kind: string;
  type: string;
  getAsFile(): File | null;
}

export function extractPastedImageFiles(
  items: ArrayLike<ClipboardItemLike> | null | undefined,
): File[] {
  if (!items || items.length === 0) return [];
  const files: File[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.kind !== "file") continue;
    const type = (item.type || "").toLowerCase();
    if (type !== "image/png" && type !== "image/jpeg") continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return files;
}

export function formatDraftSizeHint(text: string): string | null {
  const chars = text.length;
  if (chars < DRAFT_HINT_MIN_CHARS) return null;
  const approxTokens = Math.max(1, Math.round(chars / 4));
  const tokLabel =
    approxTokens >= 1000
      ? `~${(approxTokens / 1000).toFixed(1)}k tok`
      : `~${approxTokens} tok`;
  return `${tokLabel} · ${chars.toLocaleString()} chars`;
}
