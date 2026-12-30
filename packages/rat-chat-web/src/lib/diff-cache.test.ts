import { describe, expect, test } from "bun:test";
import {
  clearDiffCacheForTest,
  computeInlineDiff,
  computeLineDiff,
  formatUnifiedDiffText,
  pairSplitDiffLines,
} from "./diff-cache";

describe("computeLineDiff", () => {
  test("computes LCS diff with line numbers and counts", () => {
    clearDiffCacheForTest();
    const diff = computeLineDiff(
      "const a = 1;\nconst b = 2;\nconst c = 3;\n",
      "const a = 1;\nconst b = 20;\nconst c = 3;\nconst d = 4;\n",
    );

    expect(diff.added).toBe(2);
    expect(diff.removed).toBe(1);
    expect(diff.truncated).toBe(false);
    expect(diff.lines.map(({ kind, text, oldLine, newLine }) => ({ kind, text, oldLine, newLine }))).toEqual([
      { kind: "context", text: "const a = 1;", oldLine: 1, newLine: 1 },
      { kind: "remove", text: "const b = 2;", oldLine: 2, newLine: null },
      { kind: "add", text: "const b = 20;", oldLine: null, newLine: 2 },
      { kind: "context", text: "const c = 3;", oldLine: 3, newLine: 3 },
      { kind: "add", text: "const d = 4;", oldLine: null, newLine: 4 },
    ]);
    expect(diff.lines[1].inlineSpans).toEqual([
      { text: "const b = ", changed: false },
      { text: "2", changed: true },
      { text: ";", changed: false },
    ]);
    expect(diff.lines[2].inlineSpans).toEqual([
      { text: "const b = ", changed: false },
      { text: "20", changed: true },
      { text: ";", changed: false },
    ]);
  });

  test("collapses long unchanged context runs into expandable gaps", () => {
    clearDiffCacheForTest();
    const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    const after = [...before];
    after[0] = "line 1 edited";
    after[19] = "line 20 edited";

    const diff = computeLineDiff(before.join("\n"), after.join("\n"));
    expect(diff.segments.some((seg) => seg.kind === "gap")).toBe(true);
    const gap = diff.segments.find((seg) => seg.kind === "gap");
    expect(gap && gap.kind === "gap" ? gap.lines.length : 0).toBeGreaterThan(5);
  });

  test("returns cached result by reference on identical inputs", () => {
    clearDiffCacheForTest();
    const first = computeLineDiff("hello\nworld", "hello\nrat");
    const second = computeLineDiff("hello\nworld", "hello\nrat");
    expect(second).toBe(first);
  });

  test("formats unified diff text with file header", () => {
    clearDiffCacheForTest();
    const diff = computeLineDiff("a\nb", "a\nc");
    expect(formatUnifiedDiffText(diff, "src/app.ts")).toBe(
      "--- a/src/app.ts\n+++ b/src/app.ts\n a\n-b\n+c",
    );
  });

  test("computeInlineDiff highlights only changed tokens and handles very long lines", () => {
    const { oldSpans, newSpans } = computeInlineDiff(
      "export function parse(input: string): number {",
      "export async function parse(input: string): Promise<number> {",
    );
    expect(oldSpans.some((s) => !s.changed && s.text.includes("function parse"))).toBe(true);
    expect(newSpans.some((s) => s.changed && s.text.includes("async"))).toBe(true);
    expect(newSpans.some((s) => s.changed && s.text.includes("Promise<"))).toBe(true);

    const longPrefix = "x".repeat(1400);
    const longDiff = computeInlineDiff(`${longPrefix}OLD_TAIL`, `${longPrefix}NEW_TAIL`);
    expect(longDiff.oldSpans[0]).toEqual({ text: longPrefix, changed: false });
    expect(longDiff.oldSpans[1]).toEqual({ text: "OLD", changed: true });
    expect(longDiff.newSpans[1]).toEqual({ text: "NEW", changed: true });
  });

  test("pairSplitDiffLines aligns adjacent remove/add hunks side-by-side", () => {
    clearDiffCacheForTest();
    const diff = computeLineDiff("a\nb1\nb2\nc", "a\nb1_new\nc\nd");
    const rows = pairSplitDiffLines(diff.lines);
    expect(rows).toHaveLength(5);
    expect(rows[0].left?.text).toBe("a");
    expect(rows[0].right?.text).toBe("a");
    expect(rows[1].left?.text).toBe("b1");
    expect(rows[1].right?.text).toBe("b1_new");
    expect(rows[2].left?.text).toBe("b2");
    expect(rows[2].right).toBeNull();
    expect(rows[3].left?.text).toBe("c");
    expect(rows[3].right?.text).toBe("c");
    expect(rows[4].left).toBeNull();
    expect(rows[4].right?.text).toBe("d");
  });
});
