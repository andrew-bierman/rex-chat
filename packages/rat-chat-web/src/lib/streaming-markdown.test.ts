import { describe, expect, it } from "bun:test";
import { rehypeStampPositions } from "./streaming-markdown";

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
});
