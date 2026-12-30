import type { CompletedTurn } from "@/api/types";
import { describe, expect, test } from "bun:test";
import type { LiveTurnView } from "./chat-state";
import {
  countFencedCodeBlocks,
  estimateTokenCount,
  formatDuration,
  formatTokenCount,
  formatTokenRate,
  summarizeLiveTurnUsage,
  summarizeSessionUsage,
  summarizeTurnUsage,
} from "./turn-metrics";

describe("turn-metrics", () => {
  test("estimateTokenCount handles empty, prose, code, and unicode text", () => {
    expect(estimateTokenCount("")).toBe(0);
    expect(estimateTokenCount("   \n\t  ")).toBe(0);
    expect(estimateTokenCount("hello world")).toBeGreaterThanOrEqual(2);
    expect(estimateTokenCount("const answer = computeLineDiff(oldText, newText);")).toBeGreaterThan(8);
    expect(estimateTokenCount("日本語テスト")).toBe(6);
    expect(estimateTokenCount("🚀🔥")).toBe(4);
    expect(estimateTokenCount("café — résumé")).toBeGreaterThan(2);
  });

  test("formatTokenCount formats compact human-readable token counts", () => {
    expect(formatTokenCount(0)).toBe("~0 tok");
    expect(formatTokenCount(420)).toBe("~420 tok");
    expect(formatTokenCount(1850)).toBe("~1.9k tok");
    expect(formatTokenCount(125_000)).toBe("~125k tok");
    expect(formatTokenCount(1_450_000)).toBe("~1.45M tok");
  });

  test("formatDuration formats ms, seconds, minutes, and hours cleanly", () => {
    expect(formatDuration(0)).toBe("0ms");
    expect(formatDuration(450)).toBe("450ms");
    expect(formatDuration(3420)).toBe("3.4s");
    expect(formatDuration(60_000)).toBe("1m");
    expect(formatDuration(84_200)).toBe("1m 24s");
    expect(formatDuration(3_720_000)).toBe("1h 2m");
  });

  test("formatTokenRate suppresses noisy short bursts and formats steady throughput", () => {
    expect(formatTokenRate(10, 200)).toBeNull();
    expect(formatTokenRate(2, 1000)).toBeNull();
    expect(formatTokenRate(120, 2000)).toBe("60 tok/s");
  });

  test("countFencedCodeBlocks counts paired fenced blocks accurately", () => {
    expect(countFencedCodeBlocks("plain prose")).toBe(0);
    expect(countFencedCodeBlocks("```ts\nconst x = 1;\n```")).toBe(1);
    expect(
      countFencedCodeBlocks("intro\n```rs\nfn main() {}\n```\nmid\n  ```sh\necho hi\n```\nend"),
    ).toBe(2);
    // Unclosed fence while streaming doesn't count as complete yet
    expect(countFencedCodeBlocks("```ts\nconst x = 1;")).toBe(0);
  });

  test("summarizeTurnUsage breaks down prompt, reply, thought, tool tokens, and duration", () => {
    const turn: CompletedTurn = {
      prompt: "Refactor the parser module cleanly.",
      reply: "",
      content: {
        prompt: [
          {
            source: "user",
            content: { type: "resource", text: "export function parse() { return 1; }" },
          },
        ],
        reply: [
          { source: "thought", content: { type: "text", text: "Analyzing parser structure." } },
          { source: "tool", content: { type: "text", text: "14 tests passed" } },
          {
            source: "tool",
            tool_content: { type: "diff", path: "parser.ts", oldText: "return 1;", newText: "return 2;" },
          },
          {
            source: "assistant",
            content: {
              type: "text",
              text: "Updated the parser:\n```ts\nexport const parse = () => 2;\n```",
            },
          },
        ],
      },
    };

    const usage = summarizeTurnUsage(turn, 2750);
    expect(usage.promptTokens).toBeGreaterThan(8);
    expect(usage.thoughtTokens).toBeGreaterThan(2);
    expect(usage.toolTokens).toBeGreaterThan(4);
    expect(usage.replyTokens).toBeGreaterThan(6);
    expect(usage.totalTokens).toBe(
      usage.promptTokens + usage.replyTokens + usage.thoughtTokens + usage.toolTokens,
    );
    expect(usage.codeBlocks).toBe(1);
    expect(usage.durationMs).toBe(2750);

    // Cached base usage stays consistent across varying duration lookups and invalidates on mutation.
    const retimed = summarizeTurnUsage(turn, 4100);
    expect(retimed.totalTokens).toBe(usage.totalTokens);
    expect(retimed.durationMs).toBe(4100);

    const mutable: CompletedTurn = { prompt: "short", reply: "ok" };
    const initial = summarizeTurnUsage(mutable);
    mutable.reply =
      "a much longer assistant response with several extra words and\n```ts\nconst n = 1;\n```";
    const updated = summarizeTurnUsage(mutable);
    expect(updated.replyTokens).toBeGreaterThan(initial.replyTokens);
    expect(updated.codeBlocks).toBe(1);
  });

  test("summarizeLiveTurnUsage and summarizeSessionUsage aggregate cleanly", () => {
    const live: LiveTurnView = {
      thoughts: ["Checking files and running unit tests"],
      assistantText: "Here is the summary of changes across the repo.",
      richBlocks: [{ source: "tool", content: { type: "text", text: "ok" } }],
      tools: [
        {
          tool_call_id: "t1",
          title: "Run tests",
          status: "completed",
          rawOutput: "all green",
        },
      ],
      dropped: false,
    };
    const liveUsage = summarizeLiveTurnUsage(live);
    expect(liveUsage.outputTokens).toBe(liveUsage.replyTokens + liveUsage.thoughtTokens);
    expect(liveUsage.toolTokens).toBeGreaterThan(0);

    const turns: CompletedTurn[] = [
      { prompt: "first", reply: "first reply" },
      { prompt: "second", reply: "second reply" },
    ];
    const durations = new Map<number, number>([[0, 1200], [1, 800]]);
    const session = summarizeSessionUsage(turns, durations);
    expect(session.timedTurns).toBe(2);
    expect(session.totalDurationMs).toBe(2000);
    expect(session.totalTokens).toBe(session.promptTokens + session.outputTokens);
  });
});
