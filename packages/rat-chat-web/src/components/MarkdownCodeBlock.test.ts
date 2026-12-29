import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { extractCodeBlockProps } from "./MarkdownCodeBlock";

describe("extractCodeBlockProps", () => {
  test("extracts language class and strips single trailing newline from code element", () => {
    const child = createElement(
      "code",
      { className: "language-ts" },
      "const x = 1;\nconst y = 2;\n",
    );
    expect(extractCodeBlockProps(child)).toEqual({
      code: "const x = 1;\nconst y = 2;",
      language: "ts",
    });
  });

  test("handles missing language and nested text arrays cleanly", () => {
    const child = createElement("code", {}, ["echo ", "hello\n"]);
    expect(extractCodeBlockProps(child)).toEqual({
      code: "echo hello",
      language: undefined,
    });
  });

  test("handles plain string children directly", () => {
    expect(extractCodeBlockProps("raw snippet\n")).toEqual({
      code: "raw snippet",
      language: undefined,
    });
  });
});
