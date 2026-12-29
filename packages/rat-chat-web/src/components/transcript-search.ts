import type { CompletedTurn, ContentBlock, RichEntry, ToolContent } from "@/api/types";

function contentBlockMatches(block: ContentBlock | undefined, needle: string): boolean {
  if (!block) return false;
  if ("text" in block && typeof block.text === "string" && block.text.toLowerCase().includes(needle)) {
    return true;
  }
  if ("name" in block && typeof block.name === "string" && block.name.toLowerCase().includes(needle)) {
    return true;
  }
  if ("uri" in block && typeof block.uri === "string" && block.uri.toLowerCase().includes(needle)) {
    return true;
  }
  if ("resource" in block && block.resource && typeof block.resource === "object") {
    const res = block.resource as { uri?: unknown; text?: unknown };
    if (typeof res.uri === "string" && res.uri.toLowerCase().includes(needle)) return true;
    if (typeof res.text === "string" && res.text.toLowerCase().includes(needle)) return true;
  }
  return false;
}

function toolContentMatches(tc: ToolContent | undefined, needle: string): boolean {
  if (!tc) return false;
  return (
    (typeof tc.path === "string" && tc.path.toLowerCase().includes(needle)) ||
    (typeof tc.oldText === "string" && tc.oldText.toLowerCase().includes(needle)) ||
    (typeof tc.newText === "string" && tc.newText.toLowerCase().includes(needle))
  );
}

function richEntryMatches(entry: RichEntry, needle: string): boolean {
  if (typeof entry.notice === "string" && entry.notice.toLowerCase().includes(needle)) {
    return true;
  }
  return (
    contentBlockMatches(entry.content, needle) ||
    toolContentMatches(entry.tool_content, needle)
  );
}

/** Returns true when any text, resource, diff, or notice in `turn` matches `query` (case-insensitive). */
export function turnMatchesQuery(turn: CompletedTurn, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  if (turn.prompt.toLowerCase().includes(needle)) return true;
  if (turn.reply.toLowerCase().includes(needle)) return true;
  if (turn.content?.prompt?.some((entry) => richEntryMatches(entry, needle))) return true;
  if (turn.content?.reply?.some((entry) => richEntryMatches(entry, needle))) return true;
  return false;
}

export interface IndexedTurn {
  turn: CompletedTurn;
  index: number;
}

/** Filters `turns` by `query` while preserving each turn's original transcript index. */
export function filterCompletedTurns(
  turns: readonly CompletedTurn[],
  query: string,
): IndexedTurn[] {
  const trimmed = query.trim();
  if (!trimmed) {
    return turns.map((turn, index) => ({ turn, index }));
  }
  const matches: IndexedTurn[] = [];
  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index]!;
    if (turnMatchesQuery(turn, trimmed)) {
      matches.push({ turn, index });
    }
  }
  return matches;
}
