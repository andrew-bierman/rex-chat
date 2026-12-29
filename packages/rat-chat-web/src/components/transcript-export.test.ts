import type { CompletedTurn } from "@/api/types";
import { describe, expect, test } from "bun:test";
import {
  formatTranscriptMarkdown,
  sanitizeExportFilename,
} from "./transcript-export";

describe("formatTranscriptMarkdown", () => {
  const fixedDate = new Date("2026-12-29T17:00:00.000Z");

  test("formats plain and rich turns into structured Markdown", () => {
    const turns: CompletedTurn[] = [
      {
        prompt: "Fix the bug",
        reply: "Fallback reply",
        content: {
          prompt: [
            {
              source: "user",
              content: {
                type: "resource_link",
                name: "lib.rs",
                uri: "file:///src/lib.rs",
              },
            },
          ],
          reply: [
            {
              source: "thought",
              content: { type: "text", text: "Checking lib.rs first" },
            },
            {
              source: "assistant",
              content: { type: "text", text: "Patched `lib.rs`." },
            },
            {
              source: "tool",
              tool_content: {
                type: "diff",
                path: "src/lib.rs",
                oldText: "let x = 1;",
                newText: "let x = 2;",
              },
            },
          ],
        },
      },
    ];

    const md = formatTranscriptMarkdown(turns, {
      session: "sess-123",
      exportedAt: fixedDate,
    });

    expect(md).toContain("# Rex Chat Transcript — sess-123");
    expect(md).toContain("_Exported 2026-12-29T17:00:00.000Z · 1 turn_");
    expect(md).toContain("## Turn 1");
    expect(md).toContain("### User");
    expect(md).toContain("Fix the bug");
    expect(md).toContain("- Resource: [lib.rs](file:///src/lib.rs)");
    expect(md).toContain("### Assistant");
    expect(md).toContain("Patched `lib.rs`.");
    expect(md).toContain("```diff\n--- a/src/lib.rs\n+++ b/src/lib.rs");
    expect(md).not.toContain("Checking lib.rs first");

    const withThoughts = formatTranscriptMarkdown(turns, {
      session: "sess-123",
      includeThoughts: true,
      exportedAt: fixedDate,
    });
    expect(withThoughts).toContain("> *Thinking:* Checking lib.rs first");
  });

  test("falls back to plain reply when rich reply is absent", () => {
    const turns: CompletedTurn[] = [{ prompt: "hi", reply: "hello there" }];
    const md = formatTranscriptMarkdown(turns, { exportedAt: fixedDate });
    expect(md).toContain("# Rex Chat Transcript");
    expect(md).toContain("hello there");
  });
});

describe("sanitizeExportFilename", () => {
  test("sanitizes session ids into safe filenames", () => {
    expect(sanitizeExportFilename("session:abc/123")).toBe(
      "session-abc-123-transcript.md",
    );
    expect(sanitizeExportFilename(null)).toBe("rex-chat-transcript.md");
  });
});
