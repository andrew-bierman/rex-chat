import { describe, expect, it } from "bun:test";
import { rehypeStampPositions, streamingRehypePlugins } from "./streaming-markdown";

describe("rehypeStampPositions", () => {
  const paragraph = (value: string) => ({
    type: "root",
    children: [{ type: "element", children: [{ type: "text", value }], position: undefined as unknown }],
  });
  const stamped = (value: string) => {
    const tree = paragraph(value);
    rehypeStampPositions()(tree);
    return tree.children[0]!.position;
  };

  it("gives a paragraph a new position whenever its text grows", () => {
    expect(stamped("C0")).toBeDefined();
    expect(stamped("C0 C1")).not.toEqual(stamped("C0"));
  });

  it("is stable for unchanged text, so finished blocks are not re-rendered", () => {
    expect(stamped("C0 C1")).toEqual(stamped("C0 C1"));
  });

  it("stamps pre-order line numbers and cumulative subtree lengths in one pass across deep trees", () => {
    const tree = {
      type: "root",
      position: undefined as unknown,
      children: [
        {
          type: "element",
          position: undefined as unknown,
          children: [
            { type: "text", value: "abc", position: undefined as unknown },
            {
              type: "element",
              position: undefined as unknown,
              children: [{ type: "text", value: "de", position: undefined as unknown }],
            },
          ],
        },
      ],
    };
    rehypeStampPositions()(tree);
    expect(tree.position).toEqual({
      start: { line: 1, column: 1 },
      end: { line: 1, column: 6 },
    });
    expect(tree.children[0]!.position).toEqual({
      start: { line: 2, column: 1 },
      end: { line: 2, column: 6 },
    });
    expect(tree.children[0]!.children[1]!.position).toEqual({
      start: { line: 4, column: 1 },
      end: { line: 4, column: 3 },
    });
  });

  it("keeps finished sibling positions stable while a trailing paragraph streams", () => {
    const makeTree = (tail: string) => ({
      type: "root",
      children: [
        { type: "element", children: [{ type: "text", value: "Done paragraph" }], position: undefined as unknown },
        {
          type: "element",
          children: [
            { type: "element", children: [{ type: "text", value: "prefix " }], position: undefined as unknown },
            { type: "text", value: tail, position: undefined as unknown },
          ],
          position: undefined as unknown,
        },
      ],
    });

    const first = makeTree("hi");
    const second = makeTree("hi there");
    rehypeStampPositions()(first);
    rehypeStampPositions()(second);

    expect(first.children[0].position).toEqual(second.children[0].position);
    expect(first.children[1].position).not.toEqual(second.children[1].position);
    expect(first.children[1].position).toEqual({
      start: { line: 4, column: 1 },
      end: { line: 4, column: "prefix hi".length + 1 },
    });
    expect(second.children[1].position).toEqual({
      start: { line: 4, column: 1 },
      end: { line: 4, column: "prefix hi there".length + 1 },
    });
  });

  it("handles empty roots, missing children, and undefined text values cleanly", () => {
    const tree = {
      type: "root",
      children: [
        { type: "element", position: undefined as unknown },
        { type: "text", position: undefined as unknown },
        { type: "element", children: [], position: undefined as unknown },
      ],
      position: undefined as unknown,
    };

    rehypeStampPositions()(tree);

    expect(tree.position).toEqual({ start: { line: 1, column: 1 }, end: { line: 1, column: 1 } });
    expect(tree.children[0].position).toEqual({ start: { line: 2, column: 1 }, end: { line: 2, column: 1 } });
    expect(tree.children[1].position).toEqual({ start: { line: 3, column: 1 }, end: { line: 3, column: 1 } });
    expect(tree.children[2].position).toEqual({ start: { line: 4, column: 1 }, end: { line: 4, column: 1 } });
  });

  it("appends rehypeStampPositions after default Streamdown rehype plugins", () => {
    expect(Array.isArray(streamingRehypePlugins)).toBe(true);
    expect(streamingRehypePlugins.length).toBeGreaterThanOrEqual(2);
    expect(streamingRehypePlugins[streamingRehypePlugins.length - 1]).toBe(rehypeStampPositions);
  });
});
