import { describe, expect, test } from "bun:test";
import {
  clearHighlightCacheForTest,
  highlightCacheSizeForTest,
  highlightCodeCached,
  languageFromPath,
  normalizeCodeLanguage,
  splitCodeLines,
} from "./code-highlight";

describe("code-highlight", () => {
  test("normalizeCodeLanguage normalizes aliases and class prefixes", () => {
    expect(normalizeCodeLanguage("language-ts")).toEqual({
      id: "typescript",
      label: "TypeScript",
    });
    expect(normalizeCodeLanguage("rs")).toEqual({
      id: "rust",
      label: "Rust",
    });
    expect(normalizeCodeLanguage("bash title=demo.sh")).toEqual({
      id: "bash",
      label: "Bash",
    });
    expect(normalizeCodeLanguage("")).toEqual({
      id: "text",
      label: "Plain text",
    });
    expect(normalizeCodeLanguage("zig")).toEqual({
      id: "zig",
      label: "ZIG",
    });
  });

  test("splitCodeLines strips single trailing newline without dropping blank interior lines", () => {
    expect(splitCodeLines("")).toEqual([""]);
    expect(splitCodeLines("a\nb\n")).toEqual(["a", "b"]);
    expect(splitCodeLines("a\n\nb\r\n")).toEqual(["a", "", "b"]);
  });

  test("highlights TypeScript keywords, types, functions, strings, numbers, and comments", () => {
    const result = highlightCodeCached(
      `// compute\nexport const count: MyType = compute(42, "ok");\n`,
      "ts",
    );
    expect(result.lineCount).toBe(2);
    expect(result.lines[0]).toEqual([{ kind: "comment", text: "// compute" }]);
    const line1 = result.lines[1];
    expect(line1.some((t) => t.kind === "keyword" && t.text === "export")).toBe(true);
    expect(line1.some((t) => t.kind === "type" && t.text === "MyType")).toBe(true);
    expect(line1.some((t) => t.kind === "function" && t.text === "compute")).toBe(true);
    expect(line1.some((t) => t.kind === "number" && t.text === "42")).toBe(true);
    expect(line1.some((t) => t.kind === "string" && t.text === '"ok"')).toBe(true);
  });

  test("highlights Rust lifetimes and macros without misparsing quotes", () => {
    const result = highlightCodeCached(
      `pub fn greet<'a>(name: &'a str) {\n    println!("hi {name}");\n}`,
      "rust",
    );
    expect(result.lines[0].some((t) => t.kind === "type" && t.text === "'a")).toBe(true);
    expect(result.lines[1].some((t) => t.kind === "function" && t.text === "println")).toBe(true);
    expect(result.lines[1].some((t) => t.kind === "string" && t.text === '"hi {name}"')).toBe(true);
  });

  test("highlights JSON properties, strings, numbers, and booleans", () => {
    const result = highlightCodeCached(`{"enabled": true, "count": 3, "name": "rat"}`, "json");
    const tokens = result.lines[0];
    expect(tokens.some((t) => t.kind === "property" && t.text === '"enabled"')).toBe(true);
    expect(tokens.some((t) => t.kind === "keyword" && t.text === "true")).toBe(true);
    expect(tokens.some((t) => t.kind === "number" && t.text === "3")).toBe(true);
    expect(tokens.some((t) => t.kind === "string" && t.text === '"rat"')).toBe(true);
  });

  test("highlights diff hunks, additions, and removals", () => {
    const result = highlightCodeCached(
      `--- a/app.ts\n+++ b/app.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n ctx`,
      "diff",
    );
    expect(result.lines[0][0].kind).toBe("comment");
    expect(result.lines[2][0].kind).toBe("hunk");
    expect(result.lines[3][0].kind).toBe("remove");
    expect(result.lines[4][0].kind).toBe("add");
    expect(result.lines[5][0].kind).toBe("plain");
  });

  test("reuses cached results and bounds LRU cache capacity", () => {
    clearHighlightCacheForTest();
    const first = highlightCodeCached("const x = 1;", "ts");
    const second = highlightCodeCached("const x = 1;", "ts");
    expect(first).toBe(second);
    expect(highlightCacheSizeForTest()).toBe(1);

    for (let i = 0; i < 200; i += 1) {
      highlightCodeCached(`const v${i} = ${i};`, "ts");
    }
    expect(highlightCacheSizeForTest()).toBeLessThanOrEqual(160);
  });

  test("languageFromPath infers languages from file paths, URIs, and special filenames", () => {
    expect(languageFromPath("src/components/DiffView.tsx")).toBe("tsx");
    expect(languageFromPath("file:///workspace/rust/rat-core/src/lib.rs")).toBe("rs");
    expect(languageFromPath("Dockerfile.prod")).toBe("bash");
    expect(languageFromPath("Cargo.lock")).toBe("toml");
    expect(languageFromPath("README.MD?raw=1")).toBe("md");
    expect(languageFromPath("binary.unknown")).toBeUndefined();
    expect(languageFromPath(undefined)).toBeUndefined();
  });
});
