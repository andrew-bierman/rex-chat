import type { CompletedTurn } from "@/api/types";
import { describe, expect, test } from "bun:test";
import {
  downloadMarkdownFile,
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
    expect(md).not.toContain("Fallback reply");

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

  test("handles empty transcripts and pluralizes turn counts correctly", () => {
    const empty = formatTranscriptMarkdown([], { exportedAt: fixedDate });
    expect(empty).toBe(
      "# Rex Chat Transcript\n\n_Exported 2026-12-29T17:00:00.000Z · 0 turns_\n",
    );

    const twoTurns = formatTranscriptMarkdown(
      [
        { prompt: "first", reply: "one" },
        { prompt: "second", reply: "two" },
      ],
      { session: "", exportedAt: fixedDate },
    );
    expect(twoTurns).toContain("# Rex Chat Transcript\n");
    expect(twoTurns).toContain("_Exported 2026-12-29T17:00:00.000Z · 2 turns_");
    expect(twoTurns).toContain("## Turn 1");
    expect(twoTurns).toContain("## Turn 2");
    expect(twoTurns.endsWith("\n")).toBe(true);
  });

  test("uses default options when omitted", () => {
    const md = formatTranscriptMarkdown([{ prompt: "ping", reply: "pong" }]);
    expect(md).toMatch(
      /^# Rex Chat Transcript\n\n_Exported \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z · 1 turn_/,
    );
  });

  test("skips empty turns and omits missing User or Assistant sections", () => {
    const turns: CompletedTurn[] = [
      { prompt: "   ", reply: "\n\t" },
      { prompt: "prompt only", reply: "  " },
      { prompt: "", reply: "reply only" },
    ];

    const md = formatTranscriptMarkdown(turns, { exportedAt: fixedDate });

    expect(md).toContain("· 3 turns_");
    expect(md).not.toContain("## Turn 1");
    expect(md).toContain("## Turn 2\n\n### User\n\nprompt only");
    expect(md).not.toContain("## Turn 2\n\n### User\n\nprompt only\n\n### Assistant");
    expect(md).toContain("## Turn 3\n\n### Assistant\n\nreply only");
    expect(md).not.toContain("## Turn 3\n\n### User");
  });

  test("formats multiline thoughts with blank lines and falls back when thoughts are filtered out", () => {
    const turns: CompletedTurn[] = [
      {
        prompt: "Explain",
        reply: "Plain fallback answer",
        content: {
          prompt: [
            {
              source: "thought",
              content: { type: "text", text: "Prompt thought should stay hidden" },
            },
          ],
          reply: [
            {
              source: "thought",
              notice: "Internal note",
              content: {
                type: "text",
                text: "  Line one\n\nLine three  ",
              },
            },
          ],
        },
      },
    ];

    const withoutThoughts = formatTranscriptMarkdown(turns, {
      includeThoughts: false,
      exportedAt: fixedDate,
    });
    expect(withoutThoughts).toContain("Plain fallback answer");
    expect(withoutThoughts).not.toContain("Internal note");
    expect(withoutThoughts).not.toContain("Line one");
    expect(withoutThoughts).not.toContain("Prompt thought should stay hidden");

    const withThoughts = formatTranscriptMarkdown(turns, {
      includeThoughts: true,
      exportedAt: fixedDate,
    });
    expect(withThoughts).toContain(
      "> **Notice:** Internal note\n\n> *Thinking:* Line one\n>\n> Line three",
    );
    expect(withThoughts).not.toContain("Plain fallback answer");
    expect(withThoughts).not.toContain("Prompt thought should stay hidden");
  });

  test("formats resource links, embedded resources, images, notices, and partial diffs", () => {
    const turns: CompletedTurn[] = [
      {
        prompt: "",
        reply: "",
        content: {
          prompt: [
            {
              source: "user",
              content: {
                type: "resource_link",
                name: "   ",
                uri: "file:///unnamed.txt",
              },
            },
            {
              source: "user",
              content: {
                type: "resource_link",
                name: "  trimmed.md  ",
                uri: "file:///trimmed.md",
              },
            },
            {
              source: "user",
              content: {
                type: "image",
                mimeType: "image/png",
                data: "AAAA",
              },
            },
            {
              source: "user",
              content: {
                type: "image",
              },
            },
          ],
          reply: [
            {
              source: "assistant",
              notice: "Truncated output",
              content: {
                type: "resource",
                resource: {
                  uri: "file:///nested.ts",
                  text: "  const a = 1;\n\n",
                },
              },
            },
            {
              source: "assistant",
              content: {
                type: "resource",
                uri: "file:///top-level.txt",
                text: "top level body   ",
              },
            },
            {
              source: "assistant",
              content: {
                type: "resource",
                resource: { uri: "file:///no-body.bin" },
              },
            },
            {
              source: "assistant",
              content: {
                type: "resource",
              },
            },
            {
              source: "assistant",
              content: { type: "text", text: "   \n  " },
            },
            {
              source: "assistant",
              content: { type: "unknown_block", payload: 42 },
            },
            {
              source: "tool",
              tool_content: {
                type: "diff",
                newText: "added line",
              },
            },
            {
              source: "tool",
              tool_content: {
                type: "terminal",
              },
            },
          ],
        },
      },
    ];

    const md = formatTranscriptMarkdown(turns, { exportedAt: fixedDate });

    expect(md).toContain("- Resource: [file:///unnamed.txt](file:///unnamed.txt)");
    expect(md).toContain("- Resource: [trimmed.md](file:///trimmed.md)");
    expect(md).toContain("*[Image attachment (image/png)]*");
    expect(md).toContain("*[Image attachment (image)]*");
    expect(md).toContain(
      "> **Notice:** Truncated output\n\n**Resource:** `file:///nested.ts`\n\n```\n  const a = 1;\n```",
    );
    expect(md).toContain(
      "**Resource:** `file:///top-level.txt`\n\n```\ntop level body\n```",
    );
    expect(md).toContain("- Resource: `file:///no-body.bin`");
    expect(md).toContain("- Resource: `embedded resource`");
    expect(md).toContain("```diff\n+added line\n```");
    expect(md).not.toContain("unknown_block");
    expect(md).not.toContain("terminal");
  });
});

describe("sanitizeExportFilename", () => {
  test("sanitizes session ids into safe filenames", () => {
    expect(sanitizeExportFilename("session:abc/123")).toBe(
      "session-abc-123-transcript.md",
    );
    expect(sanitizeExportFilename(null)).toBe("rex-chat-transcript.md");
  });

  test("handles undefined, blank, punctuation-only, and padded inputs", () => {
    expect(sanitizeExportFilename(undefined)).toBe("rex-chat-transcript.md");
    expect(sanitizeExportFilename("")).toBe("rex-chat-transcript.md");
    expect(sanitizeExportFilename("   \t\n  ")).toBe("rex-chat-transcript.md");
    expect(sanitizeExportFilename("///:::!!!")).toBe("rex-chat-transcript.md");
    expect(sanitizeExportFilename("---alpha.beta_2---")).toBe(
      "alpha.beta_2-transcript.md",
    );
    expect(sanitizeExportFilename("  Team / Sprint #42 (QA)  ")).toBe(
      "Team-Sprint-42-QA-transcript.md",
    );
  });
});

describe("downloadMarkdownFile", () => {
  test("creates a blob download link, clicks and removes it, and revokes the object URL", async () => {
    const originalDocDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "document",
    );
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    const originalSetTimeout = globalThis.setTimeout;

    const events: string[] = [];
    let capturedBlob: Blob | undefined;
    let revokedUrl: string | undefined;
    let scheduledDelay: number | undefined;
    let scheduledCallback: (() => void) | undefined;

    const fakeAnchor = {
      href: "",
      download: "",
      style: { display: "" },
      click: () => {
        events.push("click");
      },
      remove: () => {
        events.push("remove");
      },
    };

    const fakeDocument = {
      createElement: (tag: string) => {
        events.push(`createElement:${tag}`);
        return fakeAnchor;
      },
      body: {
        appendChild: (node: unknown) => {
          expect(node).toBe(fakeAnchor);
          events.push("appendChild");
          return node;
        },
      },
    };

    try {
      Object.defineProperty(globalThis, "document", {
        value: fakeDocument,
        configurable: true,
        writable: true,
      });
      URL.createObjectURL = ((obj: Parameters<typeof URL.createObjectURL>[0]) => {
        capturedBlob = obj as Blob;
        events.push("createObjectURL");
        return "blob:rex-chat/transcript-1";
      }) as typeof URL.createObjectURL;
      URL.revokeObjectURL = (url: string) => {
        revokedUrl = url;
        events.push("revokeObjectURL");
      };
      globalThis.setTimeout = ((fn: () => void, delay?: number) => {
        scheduledCallback = fn;
        scheduledDelay = delay;
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }) as unknown as typeof setTimeout;

      downloadMarkdownFile("demo-transcript.md", "# Transcript\n");

      expect(capturedBlob).toBeInstanceOf(Blob);
      expect(capturedBlob?.type).toBe("text/markdown;charset=utf-8");
      expect(await capturedBlob?.text()).toBe("# Transcript\n");
      expect(fakeAnchor.href).toBe("blob:rex-chat/transcript-1");
      expect(fakeAnchor.download).toBe("demo-transcript.md");
      expect(fakeAnchor.style.display).toBe("none");
      expect(events).toEqual([
        "createObjectURL",
        "createElement:a",
        "appendChild",
        "click",
        "remove",
      ]);
      expect(scheduledDelay).toBe(1000);
      expect(revokedUrl).toBeUndefined();

      scheduledCallback?.();
      expect(revokedUrl).toBe("blob:rex-chat/transcript-1");
    } finally {
      if (originalDocDescriptor) {
        Object.defineProperty(globalThis, "document", originalDocDescriptor);
      } else {
        delete (globalThis as Record<string, unknown>).document;
      }
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
      globalThis.setTimeout = originalSetTimeout;
    }
  });
});
