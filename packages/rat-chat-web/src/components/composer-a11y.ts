import { MAX_ATTACHMENTS } from "@/api/attachments";
import type { PermissionOptionId } from "@/api/types";

/** Keyboard hint read by assistive tech for the prompt textarea. */
export const COMPOSER_KEYBOARD_HINT =
  "Press Enter to send, Shift+Enter for a new line. Use Up and Down arrows at the start or end of the prompt to browse history.";

export interface ComposerStatusInput {
  blocked: boolean;
  turnActive: boolean;
  writing: boolean;
  awaitingSend: boolean;
  uncertain: boolean;
  readingAttachments: number;
}

/** Visible placeholder for the prompt textarea. */
export function composerPlaceholder({
  blocked,
  turnActive,
}: Pick<ComposerStatusInput, "blocked" | "turnActive">): string {
  if (blocked) return "Session is blocked…";
  if (turnActive) return "Agent is working…";
  return "Ask Rat anything… (Enter to send, Shift+Enter for newline)";
}

/**
 * Short status sentence for the composer's polite live region. Returns an empty
 * string when nothing noteworthy is happening so screen readers stay quiet.
 */
export function composerStatusMessage(input: ComposerStatusInput): string {
  if (input.readingAttachments > 0) {
    return input.readingAttachments === 1
      ? "Reading attachment…"
      : `Reading ${input.readingAttachments} attachments…`;
  }
  if (input.writing || input.awaitingSend) return "Sending message…";
  if (input.uncertain) return "Connection state uncertain; controls are locked.";
  if (input.blocked) return "Session is blocked.";
  if (input.turnActive) return "Agent is working. Press Stop to cancel.";
  return "";
}

/** Rounds non-negative finite byte counts up to whole KiB, matching the visible counter. */
export function formatKiB(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.ceil(bytes / 1024);
}

/** Accessible description of the staged-attachment counter. */
export function attachmentSummaryLabel(count: number, totalBytes: number): string {
  if (count <= 0) return "No attachments staged";
  const noun = count === 1 ? "attachment" : "attachments";
  return `${count} of ${MAX_ATTACHMENTS} ${noun} staged, ${formatKiB(totalBytes)} KiB total`;
}

/** Joins truthy DOM id tokens into a space-separated `aria-describedby` / `aria-labelledby` string. */
export function joinAriaIds(
  ...ids: Array<string | false | null | undefined>
): string | undefined {
  const tokens = ids
    .filter((id): id is string => typeof id === "string")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  return tokens.length > 0 ? tokens.join(" ") : undefined;
}

/** Button variant for a permission option; allow is primary, reject_always destructive. */
export function permissionOptionVariant(
  optionId: PermissionOptionId,
): "default" | "secondary" | "outline" | "destructive" {
  switch (optionId) {
    case "allow_once":
      return "default";
    case "allow_always":
      return "secondary";
    case "reject_always":
      return "destructive";
    default:
      return "outline";
  }
}

/**
 * Accessible name for a permission action button that carries its request context
 * while beginning with the visible option label (WCAG 2.5.3 Label in Name).
 */
export function permissionActionLabel(optionLabel: string, title: string): string {
  const label = optionLabel.trim();
  const request = title.trim();
  if (!request) return label;
  return label ? `${label}: ${request}` : request;
}

/**
 * Screen-reader summary for the pending-permissions live region.
 * Returns an empty string when no permission requests are pending so the
 * mounted live region stays silent until a request arrives.
 */
export function permissionRegionSummary(
  groups: ReadonlyArray<{ title: string }>,
): string {
  if (groups.length === 0) return "";
  if (groups.length === 1) {
    const title = groups[0]?.title.trim() ?? "";
    return title
      ? `Permission required: ${title}`
      : "1 permission request needs your response.";
  }
  return `${groups.length} permission requests need your response.`;
}

/**
 * Computes the next focused control index for horizontal/group arrow-key
 * navigation (ArrowLeft/ArrowUp/ArrowRight/ArrowDown/Home/End).
 * Returns `null` if the key does not navigate or fewer than two items exist.
 */
export function nextFocusedIndex(
  currentIndex: number,
  count: number,
  key: string,
): number | null {
  if (count <= 1) return null;
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return currentIndex < 0 ? 0 : (currentIndex + 1) % count;
    case "ArrowLeft":
    case "ArrowUp":
      return currentIndex < 0 ? count - 1 : (currentIndex - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/** Sanitizes an arbitrary key into a non-empty token safe for use inside a DOM id. */
export function domIdToken(value: string): string {
  const token = value.replace(/[^A-Za-z0-9_-]/g, "_");
  return token.length > 0 ? token : "item";
}
