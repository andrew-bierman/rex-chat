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

  test("handles empty transcripts and skips blank turns while preserving original turn numbers", () => {
    const emptyMd = formatTranscriptMarkdown([], { exportedAt: fixedDate });
    expect(emptyMd).toBe(
      "# Rex Chat Transcript\n\n_Exported 2026-12-29T17:00:00.000Z · 0 turns_\n",
    );

    const sparseTurns: CompletedTurn[] = [
      { prompt: "   \n  ", reply: "  " },
      { prompt: "Second turn prompt", reply: "" },
      { prompt: "", reply: "Reply-only turn" },
    ];
    const md = formatTranscriptMarkdown(sparseTurns, { exportedAt: fixedDate });
    expect(md).toContain("3 turns");
    expect(md).not.toContain("## Turn 1");
    expect(md).toContain("## Turn 2");
    expect(md).toContain("### User\n\nSecond turn prompt");
    expect(md).toContain("## Turn 3");
    expect(md).toContain("### Assistant\n\nReply-only turn");
  });

  test("formats multi-line thoughts, notices, embedded resources, images, fallback links, and null-side diffs", () => {
    const turns: CompletedTurn[] = [
      {
        prompt: "",
        reply: "ignored fallback when rich reply exists",
        content: {
          prompt: [
            {
              source: "user",
              content: { type: "resource_link", uri: "file:///README.md", name: "   " },
            },
            {
              source: "user",
              content: { type: "image", mimeType: "image/png" },
            },
            {
              source: "user",
              content: { type: "image" },
            },
          ],
          reply: [
            {
              source: "thought",
              notice: "Internal reasoning",
              content: { type: "text", text: "Line one\n\nLine three" },
            },
            {
              source: "assistant",
              content: {
                type: "resource",
                resource: { uri: "file:///cfg.toml", text: "port = 8080\n  " },
              },
            },
            {
              source: "assistant",
              content: {
                type: "resource",
                uri: "file:///empty.txt",
              },
            },
            {
              source: "assistant",
              content: { type: "resource" },
            },
            {
              source: "tool",
              tool_content: {
                type: "diff",
                path: "new-file.ts",
                oldText: undefined,
                newText: "export const ok = true;",
              },
            },
          ],
        },
      },
    ];

    const md = formatTranscriptMarkdown(turns, {
      includeThoughts: true,
      exportedAt: fixedDate,
    });

    expect(md).toContain("- Resource: [file:///README.md](file:///README.md)");
    expect(md).toContain("*[Image attachment (image/png)]*");
    expect(md).toContain("*[Image attachment (image)]*");
    expect(md).toContain("> **Notice:** Internal reasoning");
    expect(md).toContain("> *Thinking:* Line one\n>\n> Line three");
    expect(md).toContain("**Resource:** `file:///cfg.toml`\n\n```\nport = 8080\n```");
    expect(md).toContain("- Resource: `file:///empty.txt`");
    expect(md).toContain("- Resource: `embedded resource`");
    expect(md).toContain("```diff\n--- a/new-file.ts\n+++ b/new-file.ts");
    expect(md).toContain("+export const ok = true;");
    expect(md).not.toContain("ignored fallback when rich reply exists");
  });

  test("falls back to plain reply when rich reply contains only filtered thoughts", () => {
    const turns: CompletedTurn[] = [
      {
        prompt: "Question",
        reply: "Visible plain reply",
        content: {
          reply: [
            {
              source: "thought",
              content: { type: "text", text: "Hidden reasoning" },
            },
          ],
        },
      },
    ];

    const md = formatTranscriptMarkdown(turns, {
      includeThoughts: false,
      exportedAt: fixedDate,
    });
    expect(md).toContain("Visible plain reply");
    expect(md).not.toContain("Hidden reasoning");
  });
});

describe("sanitizeExportFilename", () => {
  test("sanitizes session ids into safe filenames", () => {
    expect(sanitizeExportFilename("session:abc/123")).toBe(
      "session-abc-123-transcript.md",
    );
    expect(sanitizeExportFilename(null)).toBe("rex-chat-transcript.md");
    expect(sanitizeExportFilename(undefined)).toBe("rex-chat-transcript.md");
    expect(sanitizeExportFilename("   ")).toBe("rex-chat-transcript.md");
    expect(sanitizeExportFilename("///@@@///")).toBe("rex-chat-transcript.md");
    expect(sanitizeExportFilename("  --prod_v1.2--  ")).toBe(
      "prod_v1.2-transcript.md",
    );
    expect(sanitizeExportFilename("café session #42")).toBe(
      "caf-session-42-transcript.md",
    );
  });
});
