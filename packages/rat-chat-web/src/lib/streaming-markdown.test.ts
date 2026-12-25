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
    return tree.children[0].position;
  };

  it("gives a paragraph a new position whenever its text grows", () => {
    expect(stamped("C0")).toBeDefined();
    expect(stamped("C0 C1")).not.toEqual(stamped("C0"));
  });

  it("is stable for unchanged text, so finished blocks are not re-rendered", () => {
    expect(stamped("C0 C1")).toEqual(stamped("C0 C1"));
  });
});
