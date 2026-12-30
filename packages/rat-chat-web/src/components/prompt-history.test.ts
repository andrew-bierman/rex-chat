import { describe, expect, test } from "bun:test";
import {
  canStepHistoryFromTextarea,
  createPromptHistory,
  mergePromptEntries,
  recordPromptEntry,
  stepPromptHistory,
} from "./prompt-history";

describe("prompt-history", () => {
  test("mergePromptEntries deduplicates consecutive items and caps length", () => {
    const merged = mergePromptEntries(
      ["first", "second", "second", "  "],
      ["second", "third", "fourth"],
      3,
    );
    expect(merged).toEqual(["second", "third", "fourth"]);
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

  test("recordPromptEntry appends and resets cursor to end", () => {
    let state = createPromptHistory(["one"]);
    state = stepPromptHistory(state, "up", "draft")!.state;
    state = recordPromptEntry(state, "two");
    expect(state.entries).toEqual(["one", "two"]);
    expect(state.cursor).toBe(2);
    expect(state.draft).toBe("");

    // Consecutive duplicate and blank prompts preserve existing entries reference.
    const sameRef = state.entries;
    const afterDup = recordPromptEntry(state, "two");
    expect(afterDup.entries).toBe(sameRef);
    const afterBlank = recordPromptEntry(afterDup, "   ");
    expect(afterBlank.entries).toBe(sameRef);

    // Respects maxEntries cap when appending new entries.
    const capped = recordPromptEntry(state, "three", 2);
    expect(capped.entries).toEqual(["two", "three"]);
    expect(capped.cursor).toBe(2);
  });

  test("canStepHistoryFromTextarea respects multiline cursor positions and selections", () => {
    expect(canStepHistoryFromTextarea("", 0, 0, "up")).toBe(true);
    expect(canStepHistoryFromTextarea("", 0, 0, "down")).toBe(true);

    const multiline = "line1\nline2\nline3";
    // On first line
    expect(canStepHistoryFromTextarea(multiline, 3, 3, "up")).toBe(true);
    expect(canStepHistoryFromTextarea(multiline, 3, 3, "down")).toBe(false);
    // On middle line
    expect(canStepHistoryFromTextarea(multiline, 8, 8, "up")).toBe(false);
    expect(canStepHistoryFromTextarea(multiline, 8, 8, "down")).toBe(false);
    // On last line
    expect(canStepHistoryFromTextarea(multiline, 14, 14, "up")).toBe(false);
    expect(canStepHistoryFromTextarea(multiline, 14, 14, "down")).toBe(true);
    // With active selection
    expect(canStepHistoryFromTextarea(multiline, 0, 3, "up")).toBe(false);
    // Exact boundary right at first/last newline
    expect(canStepHistoryFromTextarea(multiline, 5, 5, "up")).toBe(true);
    expect(canStepHistoryFromTextarea(multiline, 6, 6, "up")).toBe(false);
    expect(canStepHistoryFromTextarea(multiline, 11, 11, "down")).toBe(false);
    expect(canStepHistoryFromTextarea(multiline, 12, 12, "down")).toBe(true);
  });
});
