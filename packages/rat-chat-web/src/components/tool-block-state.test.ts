import type { CompletedTurn } from "@/api/types";
import { describe, expect, test } from "bun:test";
import {
  findNextTurnWithTools,
  formatByteSize,
  shouldAutoCollapseTool,
  summarizeToolText,
  summarizeTurnMetrics,
  TOOL_AUTO_COLLAPSE_LINES,
} from "./tool-block-state";

describe("tool-block-state", () => {
  test("formatByteSize formats bytes, KB, and MB cleanly", () => {
    expect(formatByteSize(0)).toBe("0 B");
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(1536)).toBe("1.5 KB");
    expect(formatByteSize(2 * 1024 * 1024)).toBe("2.0 MB");
  });

  test("summarizeToolText counts lines, exact UTF-8 bytes, and extracts first non-empty preview", () => {
    const summary = summarizeToolText("\n  \n  const x = 42;\nreturn x;\n");
    expect(summary.lineCount).toBe(5);
    expect(summary.preview).toBe("const x = 42;");
    expect(summary.byteSize).toBe(new TextEncoder().encode("\n  \n  const x = 42;\nreturn x;\n").length);

    const unicodeSample = "   \n⚡ café 日本語 🚀 done";
    const unicodeSummary = summarizeToolText(unicodeSample);
    expect(unicodeSummary.lineCount).toBe(2);
    expect(unicodeSummary.preview).toBe("⚡ café 日本語 🚀 done");
    expect(unicodeSummary.byteSize).toBe(new TextEncoder().encode(unicodeSample).length);
  });

  test("shouldAutoCollapseTool collapses only non-streaming outputs exceeding threshold", () => {
    expect(shouldAutoCollapseTool(TOOL_AUTO_COLLAPSE_LINES, false)).toBe(false);
    expect(shouldAutoCollapseTool(TOOL_AUTO_COLLAPSE_LINES + 1, false)).toBe(true);
    expect(shouldAutoCollapseTool(TOOL_AUTO_COLLAPSE_LINES + 50, true)).toBe(false);
  });

  test("summarizeTurnMetrics counts tools, diffs, thoughts, and attachments and caches cleanly", () => {
    const turn: CompletedTurn = {
      prompt: "inspect files",
      reply: "done",
      content: {
        prompt: [
          { source: "user", content: { type: "resource_link", uri: "file:///a.ts" } },
        ],
        reply: [
          { source: "thought", content: { type: "text", text: "thinking" } },
          { source: "tool", content: { type: "text", text: "out1" } },
          { source: "tool", content: { type: "text", text: "out2" } },
          { tool_content: { type: "diff", path: "src/app.ts", oldText: "a", newText: "b" } },
        ],
      },
    };
    const first = summarizeTurnMetrics(turn);
    expect(first).toEqual({
      tools: 2,
      diffs: 1,
      thoughts: 1,
      attachments: 1,
    });
    expect(summarizeTurnMetrics(turn)).toBe(first);
  });

  test("findNextTurnWithTools wraps cleanly in both directions", () => {
    const plain: CompletedTurn = { prompt: "hi", reply: "hello" };
    const withTool: CompletedTurn = {
      prompt: "run",
      reply: "ok",
      content: { reply: [{ source: "tool", content: { type: "text", text: "ok" } }] },
    };
    const withDiff: CompletedTurn = {
      prompt: "edit",
      reply: "edited",
      content: {
        reply: [{ tool_content: { type: "diff", path: "a.ts", oldText: "1", newText: "2" } }],
      },
    };

    const visible = [
      { turn: plain, index: 0 },
      { turn: withTool, index: 2 },
      { turn: plain, index: 3 },
      { turn: withDiff, index: 5 },
    ];

    expect(findNextTurnWithTools(visible, null, "next")).toBe(2);
    expect(findNextTurnWithTools(visible, 2, "next")).toBe(5);
    expect(findNextTurnWithTools(visible, 5, "next")).toBe(2);
    expect(findNextTurnWithTools(visible, null, "prev")).toBe(5);
    expect(findNextTurnWithTools(visible, 5, "prev")).toBe(2);
    expect(findNextTurnWithTools(visible, 2, "prev")).toBe(5);
    expect(findNextTurnWithTools([{ turn: plain, index: 0 }], null, "next")).toBeNull();
  });
});
