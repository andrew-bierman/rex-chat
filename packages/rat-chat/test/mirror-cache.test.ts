import { describe, expect, test } from "bun:test";
import { parseTerminalCaptureToHistory, stripAnsi } from "../src/mirror-parser";

describe("mirror-parser fast paths", () => {
  test("stripAnsi returns plain text untouched and strips ANSI escapes cleanly", () => {
    const plain = "❯ Hello\nPlain output without escapes";
    expect(stripAnsi(plain)).toBe(plain);
    expect(stripAnsi("\x1b[32mgreen\x1b[0m text")).toBe("green text");
    expect(stripAnsi("\x1b]0;window title\x07body")).toBe("body");
  });

  test("parseTerminalCaptureToHistory handles CRLF, clean LF, and fenced code blocks", () => {
    const raw = [
      "❯ Show snippet",
      "Here is code:",
      "```sh",
      "> not a user prompt",
      "```",
      "Done.",
    ].join("\r\n");
    const parsed = parseTerminalCaptureToHistory(raw);
    expect(parsed.trailingUserPrompt).toBeNull();
    expect(parsed.history).toEqual([
      {
        prompt: "Show snippet",
        reply: "Here is code:\n```sh\n> not a user prompt\n```\nDone.",
      },
    ]);
  });

  test("parseTerminalCaptureToHistory handles tilde fences and plain LF cleanly", () => {
    const raw = "❯ Run\n~~~\n> quoted inside tilde\n~~~\nAll good";
    const parsed = parseTerminalCaptureToHistory(raw);
    expect(parsed.history).toEqual([
      {
        prompt: "Run",
        reply: "~~~\n> quoted inside tilde\n~~~\nAll good",
      },
    ]);
  });
});
