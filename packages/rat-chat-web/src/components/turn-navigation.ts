export function stepFocusedTurn(
  current: number | null,
  direction: "prev" | "next",
  visibleIndices: number[],
): number | null {
  if (visibleIndices.length === 0) return null;
  if (current === null) {
    return direction === "next"
      ? visibleIndices[visibleIndices.length - 1]
      : visibleIndices[0];
  }
  const pos = visibleIndices.indexOf(current);
  if (pos === -1) {
    return direction === "next"
      ? visibleIndices[0]
      : visibleIndices[visibleIndices.length - 1];
  }
  const nextPos =
    direction === "next"
      ? Math.min(visibleIndices.length - 1, pos + 1)
      : Math.max(0, pos - 1);
  return visibleIndices[nextPos];
}

export type EditableTargetLike =
  | EventTarget
  | { tagName?: string; isContentEditable?: boolean }
  | null;

export function isEditableTarget(target: EditableTargetLike): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  const tag = el.tagName?.toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(el.isContentEditable);
}
