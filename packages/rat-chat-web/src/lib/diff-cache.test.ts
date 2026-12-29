import { describe, expect, test } from "bun:test";
import {
  clearDiffCacheForTest,
  computeLineDiff,
  formatUnifiedDiffText,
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
    expect(diff.lines).toEqual([
      { kind: "context", text: "const a = 1;", oldLine: 1, newLine: 1 },
      { kind: "remove", text: "const b = 2;", oldLine: 2, newLine: null },
      { kind: "add", text: "const b = 20;", oldLine: null, newLine: 2 },
      { kind: "context", text: "const c = 3;", oldLine: 3, newLine: 3 },
      { kind: "add", text: "const d = 4;", oldLine: null, newLine: 4 },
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
});
