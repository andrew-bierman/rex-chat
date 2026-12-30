/**
 * Keeps completed-turn object identity stable across state snapshots.
 *
 * The server may resend the full history (or a long tail of it) on every
 * revision. Each snapshot is freshly parsed JSON, so every turn is a new
 * object even when nothing changed, which defeats `memo(CompletedTurnItem)`
 * and re-renders markdown and syntax highlighting for the entire transcript on
 * every streamed token. Reusing the previous object for structurally equal
 * turns restores the memo hit.
 */

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const aKeys = Object.keys(ao);
  if (aKeys.length !== Object.keys(bo).length) return false;
  for (const key of aKeys) {
    if (!(key in bo) || !deepEqual(ao[key], bo[key])) return false;
  }
  return true;
}

/**
 * Returns `next` with each element replaced by the same-index element of
 * `previous` when they are structurally equal.
 */
export function reuseEqualItems<T>(previous: readonly T[], next: readonly T[]): T[] {
  const out = new Array<T>(next.length);
  for (let i = 0; i < next.length; i++) {
    const prev = i < previous.length ? previous[i] : undefined;
    out[i] = prev !== undefined && deepEqual(prev, next[i]) ? prev : next[i];
  }
  return out;
}
