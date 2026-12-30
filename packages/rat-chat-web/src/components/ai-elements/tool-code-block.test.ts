import { describe, expect, test } from "bun:test";
import { formatToolPayload, inferToolCodeLanguage } from "./code-block";

describe("inferToolCodeLanguage", () => {
  test("respects explicit non-auto language hints", () => {
    expect(inferToolCodeLanguage("plain text", "rust")).toBe("rust");
    expect(inferToolCodeLanguage("plain text", "  ts  ")).toBe("ts");
    expect(inferToolCodeLanguage(`{"a":1}`, "auto")).toBe("json");
  });

  test("detects valid JSON objects and arrays", () => {
    expect(inferToolCodeLanguage(`{"ok": true, "count": 42}`)).toBe("json");
    expect(inferToolCodeLanguage(`  [\n  "one",\n  "two"\n]  `)).toBe("json");
  });

  test("does not misclassify invalid brace text or shell output as json", () => {
    expect(inferToolCodeLanguage("{not: valid json}")).toBe("text");
    expect(inferToolCodeLanguage("PASS src/app.test.ts (12ms)\n3 tests passed")).toBe("text");
    expect(inferToolCodeLanguage("")).toBe("text");
    expect(inferToolCodeLanguage("   ")).toBe("text");
  });

  test("detects unified diffs", () => {
    expect(inferToolCodeLanguage("diff --git a/foo.ts b/foo.ts\n--- a/foo.ts\n+++ b/foo.ts")).toBe(
      "diff",
    );
    expect(inferToolCodeLanguage("--- a/foo.ts\n+++ b/foo.ts\n@@ -1 +1 @@\n-a\n+b")).toBe("diff");
    expect(inferToolCodeLanguage("@@ -10,3 +10,4 @@\n context\n+added")).toBe("diff");
  });
});

describe("formatToolPayload", () => {
  test("formats plain objects as pretty JSON", () => {
    const result = formatToolPayload({ cmd: "git status", cwd: "/repo" });
    expect(result.language).toBe("json");
    expect(result.code).toBe('{\n  "cmd": "git status",\n  "cwd": "/repo"\n}');
  });

  test("preserves strings verbatim and infers language", () => {
    expect(formatToolPayload("hello world")).toEqual({
      code: "hello world",
      language: "text",
    });
    expect(formatToolPayload('{"status":"ok"}')).toEqual({
      code: '{"status":"ok"}',
      language: "json",
    });
    expect(formatToolPayload("diff --git a/x b/x\n+hi")).toEqual({
      code: "diff --git a/x b/x\n+hi",
      language: "diff",
    });
  });

  test("handles circular objects and primitives safely without throwing", () => {
    const circular: Record<string, unknown> = { name: "loop" };
    circular.self = circular;
    const res = formatToolPayload(circular);
    expect(res.language).toBe("text");
    expect(res.code).toBe("[object Object]");

    expect(formatToolPayload(undefined)).toEqual({ code: "", language: "text" });
    expect(formatToolPayload(42)).toEqual({ code: "42", language: "text" });
    expect(formatToolPayload(true)).toEqual({ code: "true", language: "text" });
  });
});
