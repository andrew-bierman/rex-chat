import { describe, expect, test } from "bun:test";
import {
  MAX_PROMPT_HISTORY,
  canStepHistoryFromTextarea,
  createPromptHistory,
  loadStoredPromptHistory,
  mergePromptEntries,
  promptHistoryStorageKey,
  recordPromptEntry,
  resetPromptCursor,
  saveStoredPromptHistory,
  stepPromptHistory,
} from "./prompt-history";

function withMockLocalStorage(
  storage: Partial<Storage> | undefined,
  fn: () => void,
): void {
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "localStorage",
  );
  try {
    Object.defineProperty(globalThis, "localStorage", {
      value: storage,
      configurable: true,
      writable: true,
    });
    fn();
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(globalThis, "localStorage", originalDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>).localStorage;
    }
  }
}

describe("prompt-history", () => {
  test("createPromptHistory initializes empty and sanitizes initial entries", () => {
    expect(createPromptHistory()).toEqual({
      entries: [],
      cursor: 0,
      draft: "",
    });

    const overLimit = Array.from(
      { length: MAX_PROMPT_HISTORY + 5 },
      (_, i) => `prompt-${i}`,
    );
    const state = createPromptHistory(["", "  ", ...overLimit, overLimit.at(-1)!]);
    expect(state.entries).toHaveLength(MAX_PROMPT_HISTORY);
    expect(state.entries[0]).toBe("prompt-5");
    expect(state.entries[MAX_PROMPT_HISTORY - 1]).toBe(
      `prompt-${MAX_PROMPT_HISTORY + 4}`,
    );
    expect(state.cursor).toBe(MAX_PROMPT_HISTORY);
    expect(state.draft).toBe("");
  });

  test("mergePromptEntries deduplicates consecutive items and caps length", () => {
    const merged = mergePromptEntries(
      ["first", "second", "second", "  "],
      ["second", "third", "fourth"],
      3,
    );
    expect(merged).toEqual(["second", "third", "fourth"]);
  });

  test("mergePromptEntries preserves non-consecutive duplicates and raw spacing", () => {
    const existing = Object.freeze(["a", "b", "a"]);
    const incoming = Object.freeze(["", "\t\n", "a", " a ", " a "]);
    const merged = mergePromptEntries(existing, incoming);
    expect(merged).toEqual(["a", "b", "a", " a "]);
    expect(mergePromptEntries([], [])).toEqual([]);
  });

  test("stepPromptHistory navigates up/down and preserves unsent draft", () => {
    let state = createPromptHistory(["alpha", "beta", "gamma"]);

    // Up from draft saves "wip"
    const s1 = stepPromptHistory(state, "up", "wip");
    expect(s1?.text).toBe("gamma");
    state = s1!.state;

    const s2 = stepPromptHistory(state, "up", s1!.text);
    expect(s2?.text).toBe("beta");
    state = s2!.state;

    const s3 = stepPromptHistory(state, "up", s2!.text);
    expect(s3?.text).toBe("alpha");
    state = s3!.state;

    // At oldest: further up returns null
    expect(stepPromptHistory(state, "up", s3!.text)).toBeNull();

    // Down back to draft
    const d1 = stepPromptHistory(state, "down", s3!.text);
    expect(d1?.text).toBe("beta");
    state = d1!.state;

    const d2 = stepPromptHistory(state, "down", d1!.text);
    expect(d2?.text).toBe("gamma");
    state = d2!.state;

    const d3 = stepPromptHistory(state, "down", d2!.text);
    expect(d3?.text).toBe("wip");
    state = d3!.state;

    // At draft: further down returns null
    expect(stepPromptHistory(state, "down", d3!.text)).toBeNull();
  });

  test("stepPromptHistory handles empty history, single entry, draft updates, and out-of-range cursors", () => {
    const empty = createPromptHistory();
    expect(stepPromptHistory(empty, "up", "draft")).toBeNull();
    expect(stepPromptHistory(empty, "down", "draft")).toBeNull();

    // Single entry round-trip with empty draft
    let single = createPromptHistory(["only"]);
    const up = stepPromptHistory(single, "up", "");
    expect(up?.text).toBe("only");
    expect(up?.state.cursor).toBe(0);
    expect(up?.state.draft).toBe("");
    single = up!.state;

    expect(stepPromptHistory(single, "up", "modified")).toBeNull();

    const down = stepPromptHistory(single, "down", "modified");
    expect(down?.text).toBe("");
    expect(down?.state.cursor).toBe(1);

    // Stepping up again after editing draft captures the new draft
    const upAgain = stepPromptHistory(down!.state, "up", "new draft");
    expect(upAgain?.state.draft).toBe("new draft");
    const downAgain = stepPromptHistory(upAgain!.state, "down", "ignored");
    expect(downAgain?.text).toBe("new draft");

    // Out-of-bounds cursors
    const pastEnd = { entries: ["a", "b"], cursor: 99, draft: "old" };
    expect(stepPromptHistory(pastEnd, "down", "cur")).toBeNull();
    const clampedUp = stepPromptHistory(pastEnd, "up", "fresh");
    expect(clampedUp?.text).toBe("b");
    expect(clampedUp?.state.cursor).toBe(1);
    expect(clampedUp?.state.draft).toBe("fresh");

    const beforeStart = { entries: ["a", "b"], cursor: -1, draft: "" };
    expect(stepPromptHistory(beforeStart, "up", "cur")).toBeNull();
  });

  test("recordPromptEntry appends, deduplicates, skips blanks, caps length, and resets cursor", () => {
    let state = createPromptHistory(["one"]);
    state = stepPromptHistory(state, "up", "draft")!.state;
    state = recordPromptEntry(state, "two");
    expect(state.entries).toEqual(["one", "two"]);
    expect(state.cursor).toBe(2);
    expect(state.draft).toBe("");

    // Blank prompt does not append, but still resets cursor and clears draft
    const midHistory = stepPromptHistory(state, "up", "unsent")!.state;
    const afterBlank = recordPromptEntry(midHistory, "   \n ");
    expect(afterBlank.entries).toEqual(["one", "two"]);
    expect(afterBlank.cursor).toBe(2);
    expect(afterBlank.draft).toBe("");

    // Duplicate of latest entry does not append
    const afterDup = recordPromptEntry(afterBlank, "two");
    expect(afterDup.entries).toEqual(["one", "two"]);

    // Custom maxEntries trims oldest entry
    const capped = recordPromptEntry(afterDup, "three", 2);
    expect(capped.entries).toEqual(["two", "three"]);
    expect(capped.cursor).toBe(2);
  });

  test("resetPromptCursor returns same reference when already clean and resets otherwise", () => {
    const clean = createPromptHistory(["one", "two"]);
    expect(resetPromptCursor(clean)).toBe(clean);

    const browsed = stepPromptHistory(clean, "up", "draft")!.state;
    const resetFromMid = resetPromptCursor(browsed);
    expect(resetFromMid).not.toBe(browsed);
    expect(resetFromMid).toEqual({
      entries: ["one", "two"],
      cursor: 2,
      draft: "",
    });

    const returnedToDraft = stepPromptHistory(browsed, "down", "two")!.state;
    expect(returnedToDraft.cursor).toBe(2);
    expect(returnedToDraft.draft).toBe("draft");
    const resetDraft = resetPromptCursor(returnedToDraft);
    expect(resetDraft).toEqual({
      entries: ["one", "two"],
      cursor: 2,
      draft: "",
    });
  });

  test("canStepHistoryFromTextarea respects multiline cursor positions and selections", () => {
    expect(canStepHistoryFromTextarea("", 0, 0, "up")).toBe(true);
    expect(canStepHistoryFromTextarea("", 0, 0, "down")).toBe(true);

    // Single-line text allows stepping from start, middle, or end unless selected
    expect(canStepHistoryFromTextarea("hello", 0, 0, "up")).toBe(true);
    expect(canStepHistoryFromTextarea("hello", 0, 0, "down")).toBe(true);
    expect(canStepHistoryFromTextarea("hello", 3, 3, "up")).toBe(true);
    expect(canStepHistoryFromTextarea("hello", 3, 3, "down")).toBe(true);
    expect(canStepHistoryFromTextarea("hello", 5, 5, "up")).toBe(true);
    expect(canStepHistoryFromTextarea("hello", 5, 5, "down")).toBe(true);
    expect(canStepHistoryFromTextarea("hello", 1, 4, "down")).toBe(false);

    const multiline = "line1\nline2\nline3";
    // On first line (including exact boundary before first newline at index 5)
    expect(canStepHistoryFromTextarea(multiline, 3, 3, "up")).toBe(true);
    expect(canStepHistoryFromTextarea(multiline, 3, 3, "down")).toBe(false);
    expect(canStepHistoryFromTextarea(multiline, 5, 5, "up")).toBe(true);
    expect(canStepHistoryFromTextarea(multiline, 5, 5, "down")).toBe(false);
    // Right after first newline (start of middle line at index 6) and middle
    expect(canStepHistoryFromTextarea(multiline, 6, 6, "up")).toBe(false);
    expect(canStepHistoryFromTextarea(multiline, 6, 6, "down")).toBe(false);
    expect(canStepHistoryFromTextarea(multiline, 8, 8, "up")).toBe(false);
    expect(canStepHistoryFromTextarea(multiline, 8, 8, "down")).toBe(false);
    // Start of last line (index 12), middle, and end (index 17)
    expect(canStepHistoryFromTextarea(multiline, 12, 12, "up")).toBe(false);
    expect(canStepHistoryFromTextarea(multiline, 12, 12, "down")).toBe(true);
    expect(canStepHistoryFromTextarea(multiline, 14, 14, "up")).toBe(false);
    expect(canStepHistoryFromTextarea(multiline, 14, 14, "down")).toBe(true);
    expect(canStepHistoryFromTextarea(multiline, 17, 17, "up")).toBe(false);
    expect(canStepHistoryFromTextarea(multiline, 17, 17, "down")).toBe(true);
    // With active selection
    expect(canStepHistoryFromTextarea(multiline, 0, 3, "up")).toBe(false);
    expect(canStepHistoryFromTextarea(multiline, 12, 15, "down")).toBe(false);

    // Leading and trailing newlines
    expect(canStepHistoryFromTextarea("\nsecond", 0, 0, "up")).toBe(true);
    expect(canStepHistoryFromTextarea("\nsecond", 0, 0, "down")).toBe(false);
    expect(canStepHistoryFromTextarea("\nsecond", 1, 1, "up")).toBe(false);
    expect(canStepHistoryFromTextarea("\nsecond", 1, 1, "down")).toBe(true);
    expect(canStepHistoryFromTextarea("first\n", 5, 5, "up")).toBe(true);
    expect(canStepHistoryFromTextarea("first\n", 5, 5, "down")).toBe(false);
    expect(canStepHistoryFromTextarea("first\n", 6, 6, "up")).toBe(false);
    expect(canStepHistoryFromTextarea("first\n", 6, 6, "down")).toBe(true);
  });

  test("promptHistoryStorageKey normalizes session names and falls back to default", () => {
    expect(promptHistoryStorageKey("sess-42")).toBe(
      "rat-chat:prompt-history:sess-42",
    );
    expect(promptHistoryStorageKey("  my-session  ")).toBe(
      "rat-chat:prompt-history:my-session",
    );
    expect(promptHistoryStorageKey(undefined)).toBe(
      "rat-chat:prompt-history:default",
    );
    expect(promptHistoryStorageKey(null)).toBe("rat-chat:prompt-history:default");
    expect(promptHistoryStorageKey("")).toBe("rat-chat:prompt-history:default");
    expect(promptHistoryStorageKey("   \t")).toBe(
      "rat-chat:prompt-history:default",
    );
  });

  test("loadStoredPromptHistory and saveStoredPromptHistory handle storage edge cases", () => {
    // Missing localStorage global
    withMockLocalStorage(undefined, () => {
      expect(loadStoredPromptHistory("k")).toEqual([]);
      expect(() => saveStoredPromptHistory("k", ["a"])).not.toThrow();
    });

    // Normal read/write, filtering, deduplication, and capping
    const backing = new Map<string, string>();
    const memoryStorage: Partial<Storage> = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
    };

    withMockLocalStorage(memoryStorage, () => {
      expect(loadStoredPromptHistory("missing")).toEqual([]);

      backing.set("invalid-json", "{not-json");
      expect(loadStoredPromptHistory("invalid-json")).toEqual([]);

      backing.set("non-array", JSON.stringify({ entries: ["a"] }));
      expect(loadStoredPromptHistory("non-array")).toEqual([]);

      backing.set(
        "mixed",
        JSON.stringify(["one", 123, null, "  ", "one", "two", true, "three"]),
      );
      expect(loadStoredPromptHistory("mixed")).toEqual(["one", "two", "three"]);

      const many = Array.from(
        { length: MAX_PROMPT_HISTORY + 10 },
        (_, i) => `item-${i}`,
      );
      saveStoredPromptHistory("capped", many);
      const loaded = loadStoredPromptHistory("capped");
      expect(loaded).toHaveLength(MAX_PROMPT_HISTORY);
      expect(loaded[0]).toBe("item-10");
      expect(loaded[MAX_PROMPT_HISTORY - 1]).toBe(
        `item-${MAX_PROMPT_HISTORY + 9}`,
      );
    });

    // Throwing localStorage (e.g., QuotaExceededError / SecurityError)
    const throwingStorage: Partial<Storage> = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };

    withMockLocalStorage(throwingStorage, () => {
      expect(loadStoredPromptHistory("k")).toEqual([]);
      expect(() => saveStoredPromptHistory("k", ["a"])).not.toThrow();
    });
  });
});
