import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  computeReasoningDurationSeconds,
  formatThinkingLabel,
} from "./reasoning";
import {
  buildShimmerStyle,
  computeShimmerSpread,
  normalizeShimmerDuration,
} from "./shimmer";

describe("shimmer pure CSS helpers", () => {
  test("computeShimmerSpread scales with text length and guards invalid spread", () => {
    expect(computeShimmerSpread("Thinking...", 2)).toBe(22);
    expect(computeShimmerSpread("", 2)).toBe(0);
    expect(computeShimmerSpread(undefined, 2)).toBe(0);
    expect(computeShimmerSpread("Hello", -3)).toBe(0);
    expect(computeShimmerSpread("Hello", Number.NaN)).toBe(0);
    expect(computeShimmerSpread("Hello", Number.POSITIVE_INFINITY)).toBe(0);
  });

  test("normalizeShimmerDuration enforces positive finite seconds", () => {
    expect(normalizeShimmerDuration(1.4)).toBe(1.4);
    expect(normalizeShimmerDuration(0)).toBe(2);
    expect(normalizeShimmerDuration(-1)).toBe(2);
    expect(normalizeShimmerDuration(Number.NaN)).toBe(2);
    expect(normalizeShimmerDuration(Number.POSITIVE_INFINITY)).toBe(2);
  });

  test("buildShimmerStyle produces CSS custom properties for pure CSS keyframes", () => {
    const style = buildShimmerStyle("Working...", 1.5, 2) as Record<
      string,
      string
    >;
    expect(style["--spread"]).toBe("20px");
    expect(style["--shimmer-duration"]).toBe("1.5s");
    expect(style.backgroundImage).toContain("var(--bg)");
  });

  test("shimmer.tsx has zero motion/react runtime dependency", () => {
    const source = fs.readFileSync(
      path.join(import.meta.dir, "shimmer.tsx"),
      "utf8",
    );
    expect(source).not.toContain("motion/react");
    expect(source).not.toContain("motion.create");
    expect(source).toContain("rat-shimmer");
  });
});

describe("reasoning streaming & duration helpers", () => {
  test("computeReasoningDurationSeconds never returns 0 on same-millisecond completions", () => {
    expect(computeReasoningDurationSeconds(1000, 1000)).toBe(1);
    expect(computeReasoningDurationSeconds(1000, 900)).toBe(1);
    expect(computeReasoningDurationSeconds(1000, 1001)).toBe(1);
    expect(computeReasoningDurationSeconds(1000, 2000)).toBe(1);
    expect(computeReasoningDurationSeconds(1000, 2001)).toBe(2);
    expect(computeReasoningDurationSeconds(1000, 6500)).toBe(6);
  });

  test("formatThinkingLabel handles streaming, undefined, singular, and plural durations", () => {
    expect(formatThinkingLabel(true)).toBe("Thinking...");
    expect(formatThinkingLabel(true, 4)).toBe("Thinking...");
    expect(formatThinkingLabel(false, 0)).toBe("Thinking...");
    expect(formatThinkingLabel(false, undefined)).toBe(
      "Thought for a few seconds",
    );
    expect(formatThinkingLabel(false, 1)).toBe("Thought for 1 second");
    expect(formatThinkingLabel(false, 4)).toBe("Thought for 4 seconds");
  });

  test("reasoning.tsx passes streamingRehypePlugins cleanly without leaking CollapsibleContent props", () => {
    const source = fs.readFileSync(
      path.join(import.meta.dir, "reasoning.tsx"),
      "utf8",
    );
    expect(source).toContain("rehypePlugins={streamingRehypePlugins}");
    expect(source).not.toContain("<Streamdown {...props}>");
  });
});
