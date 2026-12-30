import { describe, expect, test } from "bun:test";
import type { CompletedTurn } from "@/api/types";
import { filterCompletedTurns, turnMatchesQuery } from "./transcript-search";

const SAMPLE_TURNS: CompletedTurn[] = [
  {
    prompt: "Inspect src/api/client.ts",
    reply: "Auth tokens are sent as Bearer headers.",
  },
  {
    prompt: "Run the test suite",
    reply: "",
    content: {
      prompt: [
        {
          source: "user",
          content: { type: "resource_link", name: "package.json", uri: "file:///repo/package.json" },
        },
      ],
      reply: [
        {
          source: "tool",
          tool_content: {
            type: "diff",
            path: "src/service.ts",
            oldText: "const oldVal = 1;",
            newText: "const newVal = 2;",
          },
        },
        {
          source: "assistant",
          notice: "All 115 tests passed.",
        },
      ],
    },
  },
];

describe("transcript-search", () => {
  test("empty or whitespace query returns all turns with original indices", () => {
    expect(filterCompletedTurns(SAMPLE_TURNS, "")).toEqual([
      { turn: SAMPLE_TURNS[0]!, index: 0 },
      { turn: SAMPLE_TURNS[1]!, index: 1 },
    ]);
    expect(filterCompletedTurns(SAMPLE_TURNS, "   ").length).toBe(2);
  });

  test("matches case-insensitively across prompt, reply, resource_link, tool diff, and notice", () => {
    expect(turnMatchesQuery(SAMPLE_TURNS[0]!, "BEARER")).toBe(true);
    expect(turnMatchesQuery(SAMPLE_TURNS[0]!, "client.ts")).toBe(true);
    expect(turnMatchesQuery(SAMPLE_TURNS[1]!, "package.json")).toBe(true);
    expect(turnMatchesQuery(SAMPLE_TURNS[1]!, "src/service.ts")).toBe(true);
    expect(turnMatchesQuery(SAMPLE_TURNS[1]!, "newVal")).toBe(true);
    expect(turnMatchesQuery(SAMPLE_TURNS[1]!, "115 tests")).toBe(true);
    expect(turnMatchesQuery(SAMPLE_TURNS[0]!, "nonexistent")).toBe(false);
  });

  test("cached search corpus does not match across distinct field boundaries and refreshes on mutation", () => {
    const boundaryTurn: CompletedTurn = {
      prompt: "end-of-foo",
      reply: "bar-at-start",
    };
    expect(turnMatchesQuery(boundaryTurn, "foobar")).toBe(false);
    expect(turnMatchesQuery(boundaryTurn, "end-of-foo")).toBe(true);

    boundaryTurn.reply = "updated-foobar-reply";
    expect(turnMatchesQuery(boundaryTurn, "foobar")).toBe(true);
  });

  test("filterCompletedTurns preserves original turn indices", () => {
    const filtered = filterCompletedTurns(SAMPLE_TURNS, "115 tests");
    expect(filtered).toEqual([{ turn: SAMPLE_TURNS[1]!, index: 1 }]);
  });
});
