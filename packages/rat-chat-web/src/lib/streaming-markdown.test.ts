import { describe, expect, it } from "bun:test";
import { defaultRehypePlugins } from "streamdown";
import {
  rehypeStampPositions,
  streamingRehypePlugins,
} from "./streaming-markdown";

interface TestHastNode {
  type: string;
  value?: string;
  children?: TestHastNode[];
  position?: unknown;
}

describe("rehypeStampPositions", () => {
  const paragraph = (value: string): TestHastNode => ({
    type: "root",
    children: [
      {
        type: "element",
        children: [{ type: "text", value }],
        position: undefined,
      },
    ],
  });
  const stamped = (value: string) => {
    const tree = paragraph(value);
    rehypeStampPositions()(tree);
    return tree.children?.[0].position;
  };

  it("gives a paragraph a new position whenever its text grows", () => {
    expect(stamped("C0")).toBeDefined();
    expect(stamped("C0 C1")).not.toEqual(stamped("C0"));
  });

  it("is stable for unchanged text, so finished blocks are not re-rendered", () => {
    expect(stamped("C0 C1")).toEqual(stamped("C0 C1"));
  });

  it("assigns sequential pre-order line numbers and summed text lengths across nested trees", () => {
    const textHello: TestHastNode = { type: "text", value: "hello " };
    const textWorld: TestHastNode = { type: "text", value: "world" };
    const strong: TestHastNode = { type: "element", children: [textWorld] };
    const textBang: TestHastNode = { type: "text", value: "!" };
    const para: TestHastNode = {
      type: "element",
      children: [textHello, strong, textBang],
    };
    const tree: TestHastNode = { type: "root", children: [para] };

    rehypeStampPositions()(tree);

    expect(tree.position).toEqual({
      start: { line: 1, column: 1 },
      end: { line: 1, column: 13 },
    });
    expect(para.position).toEqual({
      start: { line: 2, column: 1 },
      end: { line: 2, column: 13 },
    });
    expect(textHello.position).toEqual({
      start: { line: 3, column: 1 },
      end: { line: 3, column: 7 },
    });
    expect(strong.position).toEqual({
      start: { line: 4, column: 1 },
      end: { line: 4, column: 6 },
    });
    expect(textWorld.position).toEqual({
      start: { line: 5, column: 1 },
      end: { line: 5, column: 6 },
    });
    expect(textBang.position).toEqual({
      start: { line: 6, column: 1 },
      end: { line: 6, column: 2 },
    });
  });

  it("handles empty roots, missing text values, void elements, and non-text leaves", () => {
    const emptyRoot: TestHastNode = { type: "root", children: [] };
    rehypeStampPositions()(emptyRoot);
    expect(emptyRoot.position).toEqual({
      start: { line: 1, column: 1 },
      end: { line: 1, column: 1 },
    });

    const missingValueText: TestHastNode = { type: "text" };
    const emptyText: TestHastNode = { type: "text", value: "" };
    const voidEl: TestHastNode = { type: "element" };
    const comment: TestHastNode = { type: "comment", value: "ignored comment" };
    const mixedRoot: TestHastNode = {
      type: "root",
      children: [missingValueText, emptyText, voidEl, comment],
    };

    rehypeStampPositions()(mixedRoot);

    expect(mixedRoot.position).toEqual({
      start: { line: 1, column: 1 },
      end: { line: 1, column: 1 },
    });
    expect(missingValueText.position).toEqual({
      start: { line: 2, column: 1 },
      end: { line: 2, column: 1 },
    });
    expect(emptyText.position).toEqual({
      start: { line: 3, column: 1 },
      end: { line: 3, column: 1 },
    });
    expect(voidEl.position).toEqual({
      start: { line: 4, column: 1 },
      end: { line: 4, column: 1 },
    });
    expect(comment.position).toEqual({
      start: { line: 5, column: 1 },
      end: { line: 5, column: 1 },
    });
  });

  it("overwrites pre-existing positions and resets line numbering on each run", () => {
    const transform = rehypeStampPositions();

    const firstTree: TestHastNode = {
      type: "root",
      position: { start: { line: 99, column: 99 }, end: { line: 99, column: 99 } },
      children: [
        {
          type: "element",
          position: "stale",
          children: [{ type: "text", value: "abc" }],
        },
      ],
    };
    const secondTree: TestHastNode = {
      type: "root",
      children: [{ type: "text", value: "xy" }],
    };

    transform(firstTree);
    transform(secondTree);

    expect(firstTree.position).toEqual({
      start: { line: 1, column: 1 },
      end: { line: 1, column: 4 },
    });
    expect(firstTree.children?.[0].position).toEqual({
      start: { line: 2, column: 1 },
      end: { line: 2, column: 4 },
    });
    expect(secondTree.position).toEqual({
      start: { line: 1, column: 1 },
      end: { line: 1, column: 3 },
    });
    expect(secondTree.children?.[0].position).toEqual({
      start: { line: 2, column: 1 },
      end: { line: 2, column: 3 },
    });
  });

  it("keeps earlier sibling blocks unchanged while a later streaming block grows", () => {
    const makeDoc = (tailText: string): TestHastNode => ({
      type: "root",
      children: [
        { type: "element", children: [{ type: "text", value: "done block" }] },
        { type: "element", children: [{ type: "text", value: tailText }] },
      ],
    });

    const docA = makeDoc("chunk 1");
    const docB = makeDoc("chunk 1 + chunk 2");
    rehypeStampPositions()(docA);
    rehypeStampPositions()(docB);

    expect(docA.children?.[0].position).toEqual(docB.children?.[0].position);
    expect(docA.children?.[1].position).not.toEqual(docB.children?.[1].position);
    expect(docA.position).not.toEqual(docB.position);
  });

  it("uses UTF-16 string length for newlines and surrogate-pair emoji", () => {
    const value = "a\n🚀";
    expect(stamped(value)).toEqual({
      start: { line: 2, column: 1 },
      end: { line: 2, column: value.length + 1 },
    });
  });
});

describe("streamingRehypePlugins", () => {
  it("appends rehypeStampPositions after all default Streamdown rehype plugins", () => {
    const plugins = streamingRehypePlugins as readonly unknown[];
    const defaults = Object.values(defaultRehypePlugins) as readonly unknown[];

    expect(plugins).toHaveLength(defaults.length + 1);
    expect(plugins.slice(0, defaults.length)).toEqual(defaults);
    expect(plugins[plugins.length - 1]).toBe(rehypeStampPositions);
  });
});
