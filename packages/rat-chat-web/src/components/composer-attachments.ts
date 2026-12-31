import { canAddAttachment } from "@/api/attachments";
import type { Capabilities, DraftAttachment } from "@/api/types";

const TEXT_EXT_RE = /\.(txt|md|csv|json|log)$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g)$/i;
const DRAFT_HINT_MIN_CHARS = 120;

export function classifyAttachmentFile(
  file: Pick<File, "name" | "type">,
  caps: Capabilities,
): "image" | "text" | null {
  const mime = (file.type || "").toLowerCase();
  if (
    caps.image &&
    (mime === "image/png" || mime === "image/jpeg" || (!mime && IMAGE_EXT_RE.test(file.name)))
  ) {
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

export function hasClipboardTextItem(
  items: ArrayLike<ClipboardItemLike> | null | undefined,
): boolean {
  if (!items || items.length === 0) return false;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.kind === "string" && (item.type || "").toLowerCase().startsWith("text/")) {
      return true;
    }
  }
  return false;
}

export function unsupportedFileNotice(name: string, caps: Capabilities): string {
  const kinds: string[] = [];
  if (caps.embeddedContext) kinds.push("UTF-8 text (.txt/.md/.csv/.json/.log)");
  if (caps.image) kinds.push("PNG/JPEG images");
  const what = kinds.length > 0 ? kinds.join(" or ") : "supported files";
  return `Unsupported file "${name}". Attach ${what}.`;
}

export interface StageFilesBatchDeps {
  caps: Capabilities;
  /** Live snapshot of already-staged attachments; updated as files are added. */
  existing: Pick<DraftAttachment, "sizeBytes">[];
  readTextAttachment: (file: File) => Promise<DraftAttachment>;
  readImageAttachment: (file: File) => Promise<DraftAttachment>;
  onAdd: (item: DraftAttachment) => void;
  onNotice: (message: string) => void;
}

/**
 * Stage a batch of files one at a time. Per-file semantics: a bad file
 * (unsupported type, read error, or cap overflow) records a notice and the
 * batch continues with the next file; it never aborts the rest. Notices are
 * collected and reported once at the end, so a later success cannot erase an
 * earlier skip. `onNotice("")` is only called when every file staged.
 */
export async function stageFilesBatch(
  files: File[],
  deps: StageFilesBatchDeps,
  forcedKind?: "text" | "image",
): Promise<void> {
  const staged: Pick<DraftAttachment, "sizeBytes">[] = [...deps.existing];
  const notices: string[] = [];
  for (const file of files) {
    const kind = forcedKind ?? classifyAttachmentFile(file, deps.caps);
    if (!kind) {
      notices.push(unsupportedFileNotice(file.name, deps.caps));
      continue;
    }
    let item: DraftAttachment;
    try {
      item =
        kind === "text"
          ? await deps.readTextAttachment(file)
          : await deps.readImageAttachment(file);
    } catch (error) {
      notices.push(error instanceof Error ? error.message : "Failed to attach file.");
      continue;
    }
    const check = canAddAttachment(staged, item.sizeBytes);
    if (!check.ok) {
      notices.push(check.reason);
      continue;
    }
    staged.push(item);
    deps.onAdd(item);
  }
  deps.onNotice(notices.length > 0 ? notices.join(" ") : "");
}

export function formatDraftSizeHint(text: string): string | null {
  const chars = text.length;
  if (chars < DRAFT_HINT_MIN_CHARS) return null;
  const approxTokens = Math.max(1, Math.round(chars / 4));
  const tokLabel =
    approxTokens >= 1000
      ? `~${(approxTokens / 1000).toFixed(1)}k tok`
      : `~${approxTokens} tok`;
  // Manual grouping: toLocaleString() varies with the runtime locale.
  const grouped = chars.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${tokLabel} · ${grouped} chars`;
}
