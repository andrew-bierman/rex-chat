import { defaultRehypePlugins, type StreamdownProps } from "streamdown";

interface HastNode {
  type: string;
  value?: string;
  children?: HastNode[];
  position?: unknown;
}

/**
 * Streamdown skips re-rendering an element whose source position is unchanged,
 * but `rehype-harden` (one of its default plugins) drops positions. Every
 * element then looks unchanged, so a streaming paragraph stays frozen at its
 * first chunk. This restores positions that change whenever the text grows,
 * computing subtree text lengths in a single O(N) bottom-up pass instead of
 * re-walking descendants at every ancestor level.
 */
export function rehypeStampPositions() {
  return (tree: HastNode): void => {
    let line = 0;
    const visit = (node: HastNode): number => {
      line += 1;
      const myLine = line;
      let totalLen = 0;
      if (node.type === "text") {
        totalLen = node.value?.length ?? 0;
      }
      const children = node.children;
      if (children !== undefined) {
        for (let i = 0; i < children.length; i += 1) {
          const childLen = visit(children[i]!);
          if (node.type !== "text") {
            totalLen += childLen;
          }
        }
      }
      node.position = {
        start: { line: myLine, column: 1 },
        end: { line: myLine, column: totalLen + 1 },
      };
      return totalLen;
    };
    visit(tree);
  };
}

/** Streamdown's default plugins, sanitizing included, then the position fix. */
export const streamingRehypePlugins = [
  ...Object.values(defaultRehypePlugins),
  rehypeStampPositions,
] as NonNullable<StreamdownProps["rehypePlugins"]>;
