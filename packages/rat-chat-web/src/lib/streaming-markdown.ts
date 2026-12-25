import { defaultRehypePlugins, type StreamdownProps } from "streamdown";

interface HastNode {
  type: string;
  value?: string;
  children?: HastNode[];
  position?: unknown;
}

function textLength(node: HastNode): number {
  if (node.type === "text") return node.value?.length ?? 0;
  return (node.children ?? []).reduce((total, child) => total + textLength(child), 0);
}

/**
 * Streamdown skips re-rendering an element whose source position is unchanged,
 * but `rehype-harden` (one of its default plugins) drops positions. Every
 * element then looks unchanged, so a streaming paragraph stays frozen at its
 * first chunk. This restores positions that change whenever the text grows.
 */
export function rehypeStampPositions() {
  return (tree: HastNode): void => {
    let line = 0;
    const visit = (node: HastNode): void => {
      line += 1;
      node.position = {
        start: { line, column: 1 },
        end: { line, column: textLength(node) + 1 },
      };
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}

/** Streamdown's default plugins, sanitizing included, then the position fix. */
export const streamingRehypePlugins = [
  ...Object.values(defaultRehypePlugins),
  rehypeStampPositions,
] as NonNullable<StreamdownProps["rehypePlugins"]>;
