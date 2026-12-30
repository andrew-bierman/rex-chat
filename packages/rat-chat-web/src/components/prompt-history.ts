export const MAX_PROMPT_HISTORY = 50;

export interface PromptHistoryState {
  entries: string[];
  /**
   * Index into `entries`. `entries.length` means currently editing `draft`.
   */
  cursor: number;
  draft: string;
}

export function createPromptHistory(entries: readonly string[] = []): PromptHistoryState {
  const deduped = mergePromptEntries([], entries);
  return {
    entries: deduped,
    cursor: deduped.length,
    draft: "",
  };
}

function pushPromptEntry(out: string[], raw: string): void {
  if (!raw || !raw.trim()) return;
  if (out.length > 0 && out[out.length - 1] === raw) return;
  out.push(raw);
}

/**
 * Merges new prompt strings into an existing list, skipping empty/whitespace-only
 * prompts and consecutive duplicates, bounded to `maxEntries` most recent items.
 */
export function mergePromptEntries(
  existing: readonly string[],
  incoming: readonly string[],
  maxEntries = MAX_PROMPT_HISTORY,
): string[] {
  if (maxEntries <= 0) return [];
  const out: string[] = [];
  for (let i = 0; i < existing.length; i += 1) {
    pushPromptEntry(out, existing[i]);
  }
  for (let i = 0; i < incoming.length; i += 1) {
    pushPromptEntry(out, incoming[i]);
  }
  if (out.length > maxEntries) {
    return out.slice(out.length - maxEntries);
  }
  return out;
}

export function recordPromptEntry(
  state: PromptHistoryState,
  prompt: string,
  maxEntries = MAX_PROMPT_HISTORY,
): PromptHistoryState {
  if (maxEntries <= 0) {
    return { entries: [], cursor: 0, draft: "" };
  }
  if (!prompt || !prompt.trim()) {
    return resetPromptCursor(state);
  }
  const prev = state.entries;
  if (prev.length > 0 && prev[prev.length - 1] === prompt) {
    const entries =
      prev.length > maxEntries ? prev.slice(prev.length - maxEntries) : prev;
    return {
      entries,
      cursor: entries.length,
      draft: "",
    };
  }
  const entries =
    prev.length >= maxEntries
      ? [...prev.slice(prev.length - maxEntries + 1), prompt]
      : [...prev, prompt];
  return {
    entries,
    cursor: entries.length,
    draft: "",
  };
}

export function resetPromptCursor(state: PromptHistoryState): PromptHistoryState {
  if (state.cursor === state.entries.length && state.draft === "") {
    return state;
  }
  return {
    entries: state.entries,
    cursor: state.entries.length,
    draft: "",
  };
}

/**
 * Steps through prompt history (`up` = older, `down` = newer).
 * Preserves the user's current unsent draft when stepping up from the bottom,
 * and restores it when stepping back down past the newest entry.
 */
export function stepPromptHistory(
  state: PromptHistoryState,
  direction: "up" | "down",
  currentText: string,
): { state: PromptHistoryState; text: string } | null {
  const { entries, cursor } = state;
  if (entries.length === 0) return null;

  if (direction === "up") {
    if (cursor <= 0) return null;
    const isLeavingDraft = cursor >= entries.length;
    const nextCursor = isLeavingDraft ? entries.length - 1 : cursor - 1;
    const nextDraft = isLeavingDraft ? currentText : state.draft;
    return {
      state: {
        entries,
        cursor: nextCursor,
        draft: nextDraft,
      },
      text: entries[nextCursor],
    };
  }

  if (cursor >= entries.length) return null;
  if (cursor === entries.length - 1) {
    return {
      state: {
        entries,
        cursor: entries.length,
        draft: state.draft,
      },
      text: state.draft,
    };
  }

  const nextCursor = cursor + 1;
  return {
    state: {
      entries,
      cursor: nextCursor,
      draft: state.draft,
    },
    text: entries[nextCursor],
  };
}

/**
 * Only intercepts ArrowUp on the first line and ArrowDown on the last line
 * (with no active selection) so multiline prompt editing still works normally.
 */
export function canStepHistoryFromTextarea(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  direction: "up" | "down",
): boolean {
  if (selectionStart !== selectionEnd) return false;
  if (value.length === 0) return true;
  if (direction === "up") {
    const firstNewline = value.indexOf("\n");
    return firstNewline === -1 || firstNewline >= selectionStart;
  }
  return value.indexOf("\n", selectionEnd) === -1;
}

export function promptHistoryStorageKey(session?: string | null): string {
  const normalized = session?.trim() || "default";
  return `rat-chat:prompt-history:${normalized}`;
}

export function loadStoredPromptHistory(storageKey: string): string[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return mergePromptEntries(
      [],
      parsed.filter((item): item is string => typeof item === "string"),
    );
  } catch {
    return [];
  }
}

export function saveStoredPromptHistory(
  storageKey: string,
  entries: readonly string[],
): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(storageKey, JSON.stringify(entries.slice(-MAX_PROMPT_HISTORY)));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}
