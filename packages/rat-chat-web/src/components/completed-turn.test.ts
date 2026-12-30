import { describe, expect, test } from "bun:test";
import type { CompletedTurn, RichEntry } from "../api/types";
import {
  extractTurnCopyText,
  normalizeUserPromptEntries,
} from "./CompletedTurnItem";

describe("extractTurnCopyText", () => {
  test("extracts plain prompt and reply text", () => {
    const turn: CompletedTurn = {
      prompt: "Explain this diff",
      reply: "It fixes the race condition.",
    };
    expect(extractTurnCopyText(turn, "user")).toBe("Explain this diff");
    expect(extractTurnCopyText(turn, "assistant")).toBe("It fixes the race condition.");
  });

  test("excludes thought blocks when extracting assistant reply copy text", () => {
    const turn: CompletedTurn = {
      prompt: "Check logs",
      reply: "Fallback reply",
      content: {
        prompt: [
          { source: "user", content: { type: "text", text: "Extra context" } },
        ],
        reply: [
          { source: "thought", content: { type: "text", text: "Internal reasoning" } },
          { source: "assistant", content: { type: "text", text: "Final answer." } },
        ],
      },
    };
    expect(extractTurnCopyText(turn, "user")).toBe("Check logs\n\nExtra context");
    expect(extractTurnCopyText(turn, "assistant")).toBe("Final answer.");
  });

  test("falls back to turn.reply when rich reply has only non-text blocks", () => {
    const turn: CompletedTurn = {
      prompt: "Show diff",
      reply: "Updated file.ts",
      content: {
        reply: [
          { source: "thought", content: { type: "text", text: "Thinking..." } },
          { source: "tool", tool_content: { type: "diff", path: "file.ts", oldText: "a", newText: "b" } },
        ],
      },
    };
    expect(extractTurnCopyText(turn, "assistant")).toBe("Updated file.ts");
  });

  test("normalizeUserPromptEntries reuses already-user arrays and normalizes non-user entries", () => {
    expect(normalizeUserPromptEntries(undefined)).toBeUndefined();
    expect(normalizeUserPromptEntries([])).toBeUndefined();

    const userOnly: RichEntry[] = [
      { source: "user", content: { type: "text", text: "attached" } },
    ];
    expect(normalizeUserPromptEntries(userOnly)).toBe(userOnly);

    const mixed: RichEntry[] = [
      { source: "assistant", content: { type: "text", text: "coerced" } },
    ];
    const normalized = normalizeUserPromptEntries(mixed);
    expect(normalized).not.toBe(mixed);
    expect(normalized?.[0]?.source).toBe("user");
  });
});
