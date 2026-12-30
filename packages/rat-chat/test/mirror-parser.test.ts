import { describe, expect, test } from "bun:test";
import {
  parseTerminalCaptureToHistory,
  sanitizeMirrorText,
  stripAnsi,
  trimTrailingBlanks,
} from "../src/mirror-parser";

describe("mirror-parser", () => {
  describe("trimTrailingBlanks", () => {
    test("trims trailing spaces, tabs, and newlines while preserving leading blanks and carriage returns", () => {
      expect(trimTrailingBlanks("")).toBe("");
      expect(trimTrailingBlanks("   \t\n\n  ")).toBe("");
      expect(trimTrailingBlanks("  keep leading\t\n  \t")).toBe("  keep leading");
      expect(trimTrailingBlanks("line\r")).toBe("line\r");
    });

    test("handles long inner whitespace runs in linear time", () => {
      const payload = `start${" \t".repeat(50_000)}end   \n\t`;
      const started = performance.now();
      const result = trimTrailingBlanks(payload);
      expect(result.endsWith("end")).toBe(true);
      expect(result.length).toBe(payload.length - 5);
      expect(performance.now() - started).toBeLessThan(200);
    });
  });

  describe("stripAnsi", () => {
    test("strips CSI, SGR, OSC, DCS, APC, PM, SOS, charset, 2-byte, and truncated sequences", () => {
      expect(stripAnsi("\x1b[38;5;208morange\x1b[0m plain")).toBe("orange plain");
      expect(stripAnsi("pre\x1b]8;;https://example.com\x07link\x1b]8;;\x1b\\post")).toBe("prelinkpost");
      expect(stripAnsi("a\x1bPq#0;2;0;0;0\x1b\\b\x1b_Gdata\x1b\\c\x1b^pm\x1b\\d\x1bXsos\x07e")).toBe("abcde");
      // ESC inside OSC payload that is not ST must stay swallowed until terminator.
      expect(stripAnsi("hi\x1b]0;title\x1b[31mstill-title\x07there")).toBe("hithere");
      // Truncated sequences at end of capture are dropped cleanly.
      expect(stripAnsi("ok\x1b[38;2;255")).toBe("ok");
      expect(stripAnsi("ok\x1b]0;unterminated")).toBe("ok");
      expect(stripAnsi("ok\x1bPq#truncated")).toBe("ok");
      expect(stripAnsi("ok\x1b(Bdone\x1b")).toBe("okdone");
    });
  });

  describe("sanitizeMirrorText", () => {
    test("normalizes CRLF/CR, removes C0/DEL/C1 control chars, keeps tabs/newlines/Unicode, and trims trailing blanks", () => {
      const input = "\x00hello\x07\tworld\x1b[31m\r\nline\x7f2\x9bclean\rline3 — ❯  \n\t";
      expect(sanitizeMirrorText(input)).toBe("hello\tworld[31m\nline2clean\nline3 — ❯");
    });
  });

  describe("parseTerminalCaptureToHistory", () => {
    test("returns empty history for blank or ANSI-only captures", () => {
      expect(parseTerminalCaptureToHistory("")).toEqual({
        history: [],
        trailingUserPrompt: null,
      });
      expect(parseTerminalCaptureToHistory("\x1b[2J\x1b[H  \r\n\t ")).toEqual({
        history: [],
        trailingUserPrompt: null,
      });
    });

    test("falls back to a single (terminal) turn when no prompt markers exist", () => {
      const parsed = parseTerminalCaptureToHistory("build step 1\r\nbuild step 2\n  \n");
      expect(parsed).toEqual({
        history: [{ prompt: "(terminal)", reply: "build step 1\nbuild step 2" }],
        trailingUserPrompt: null,
      });
    });

    test("parses multi-line boxed prompts, strips box borders, and ignores empty boxed composers", () => {
      const capture = [
        "╭───────────────────────────────╮",
        "│ > Refactor the parser         │",
        "│   and add edge-case tests     │",
        "╰───────────────────────────────╯",
        "Sure — refactoring now.",
        "╭───────────────────────────────╮",
        "┃ ❯ Verify all suites pass      ┃",
        "┃   including ANSI edge cases   ┃",
        "╰───────────────────────────────╯",
        "All green!",
        "╭───────────────────────────────╮",
        "│ >                             │",
        "╰───────────────────────────────╯",
      ].join("\n");

      const parsed = parseTerminalCaptureToHistory(capture);
      expect(parsed.trailingUserPrompt).toBeNull();
      expect(parsed.history).toEqual([
        {
          prompt: "Refactor the parser\nand add edge-case tests",
          reply: "Sure — refactoring now.",
        },
        {
          prompt: "Verify all suites pass\nincluding ANSI edge cases",
          reply: "All green!",
        },
      ]);
    });

    test("disambiguates bare > prompts from Markdown blockquotes under strong or boxed prompts", () => {
      const strongTranscript = [
        "❯ Summarize the RFC",
        "Key takeaway:",
        "> Quoted requirement from section 4.2",
        "> Second quoted line",
        "",
        "❯ Next question",
        "Done.",
      ].join("\n");

      const parsedStrong = parseTerminalCaptureToHistory(strongTranscript);
      expect(parsedStrong.trailingUserPrompt).toBeNull();
      expect(parsedStrong.history).toEqual([
        {
          prompt: "Summarize the RFC",
          reply: "Key takeaway:\n> Quoted requirement from section 4.2\n> Second quoted line",
        },
        {
          prompt: "Next question",
          reply: "Done.",
        },
      ]);

      // When no strong/boxed markers appear outside fences, bare `> ` acts as the prompt prefix.
      const bareTranscript = [
        "> First bare prompt",
        "First bare answer",
        "> Second bare prompt",
        "Second bare answer",
      ].join("\n");

      const parsedBare = parseTerminalCaptureToHistory(bareTranscript);
      expect(parsedBare.trailingUserPrompt).toBeNull();
      expect(parsedBare.history).toEqual([
        { prompt: "First bare prompt", reply: "First bare answer" },
        { prompt: "Second bare prompt", reply: "Second bare answer" },
      ]);
    });

    test("protects prompt-like lines inside nested backtick and tilde fences without letting unclosed or inline fences swallow later prompts", () => {
      const capture = [
        "❯ Show fenced examples",
        "Here is a nested fence:",
        "````markdown",
        "```sh",
        "❯ not a user prompt",
        "User: also inside code",
        "```",
        "````",
        "And a tilde fence:",
        "~~~text",
        "Human: still code",
        "~~~",
        "And an inline ```backtick``` span on one line.",
        "❯ Second real prompt",
        "Opening an unclosed fence at end of screen:",
        "```ts",
        "const x = 1;",
        "❯ Third real prompt after unclosed fence",
      ].join("\n");

      const parsed = parseTerminalCaptureToHistory(capture);
      expect(parsed.history).toHaveLength(2);
      expect(parsed.history[0]?.prompt).toBe("Show fenced examples");
      expect(parsed.history[0]?.reply).toContain("❯ not a user prompt");
      expect(parsed.history[0]?.reply).toContain("Human: still code");
      expect(parsed.history[0]?.reply).toContain("inline ```backtick``` span");
      expect(parsed.history[1]?.prompt).toBe("Second real prompt");
      expect(parsed.history[1]?.reply).toContain("const x = 1;");
      expect(parsed.trailingUserPrompt).toBe("Third real prompt after unclosed fence");
    });

    test("strips trailing TUI chrome, shortcut hints, horizontal rules, spinners, and empty cursors", () => {
      const capture = [
        "› Run checks",
        "Everything passed.",
        "────────────────────────",
        "❯ ",
        "? for shortcuts",
        "shift+tab to accept edits",
        "esc to interrupt",
        "⠋ Thinking…",
      ].join("\n");

      const parsed = parseTerminalCaptureToHistory(capture);
      expect(parsed.trailingUserPrompt).toBeNull();
      expect(parsed.history).toEqual([
        { prompt: "Run checks", reply: "Everything passed." },
      ]);

      // Trailing user prompt followed only by live spinner/chrome stays in trailingUserPrompt.
      const inFlight = [
        "You: Explain caching",
        "Caching stores hot results.",
        "User: Show benchmark",
        "⠹ Working...",
        "ctrl+c to cancel",
      ].join("\n");

      const parsedInFlight = parseTerminalCaptureToHistory(inFlight);
      expect(parsedInFlight.history).toEqual([
        { prompt: "Explain caching", reply: "Caching stores hot results." },
      ]);
      expect(parsedInFlight.trailingUserPrompt).toBe("Show benchmark");
    });
  });
});
