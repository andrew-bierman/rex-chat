import type { CompletedTurn, ContentBlock, RichEntry, ToolContent } from "@/api/types";

interface CachedTurnCorpus {
  promptRef: string;
  replyRef: string;
  contentRef: CompletedTurn["content"];
  promptLen: number;
  replyLen: number;
  corpus: string;
}

const turnSearchCorpusCache = new WeakMap<CompletedTurn, CachedTurnCorpus>();

function appendContentBlockParts(block: ContentBlock | undefined, parts: string[]): void {
  if (!block) return;
  if ("text" in block && typeof block.text === "string" && block.text) {
    parts.push(block.text);
  }
  if ("name" in block && typeof block.name === "string" && block.name) {
    parts.push(block.name);
  }
  if ("uri" in block && typeof block.uri === "string" && block.uri) {
    parts.push(block.uri);
  }
  if ("resource" in block && block.resource && typeof block.resource === "object") {
    const res = block.resource as { uri?: unknown; text?: unknown };
    if (typeof res.uri === "string" && res.uri) parts.push(res.uri);
    if (typeof res.text === "string" && res.text) parts.push(res.text);
  }
}

function appendToolContentParts(tc: ToolContent | undefined, parts: string[]): void {
  if (!tc) return;
  if (typeof tc.path === "string" && tc.path) parts.push(tc.path);
  if (typeof tc.oldText === "string" && tc.oldText) parts.push(tc.oldText);
  if (typeof tc.newText === "string" && tc.newText) parts.push(tc.newText);
}

function appendRichEntryParts(entry: RichEntry, parts: string[]): void {
  if (typeof entry.notice === "string" && entry.notice) {
    parts.push(entry.notice);
  }
  appendContentBlockParts(entry.content, parts);
  appendToolContentParts(entry.tool_content, parts);
}

function getTurnSearchCorpus(turn: CompletedTurn): string {
  const promptEntries = turn.content?.prompt;
  const replyEntries = turn.content?.reply;
  const promptLen = promptEntries?.length ?? -1;
  const replyLen = replyEntries?.length ?? -1;

  const cached = turnSearchCorpusCache.get(turn);
  if (
    cached &&
    cached.promptRef === turn.prompt &&
    cached.replyRef === turn.reply &&
    cached.contentRef === turn.content &&
    cached.promptLen === promptLen &&
    cached.replyLen === replyLen
  ) {
    return cached.corpus;
  }

  const parts: string[] = [];
  if (turn.prompt) parts.push(turn.prompt);
  if (turn.reply) parts.push(turn.reply);
  if (promptEntries) {
    for (let i = 0; i < promptEntries.length; i += 1) {
      appendRichEntryParts(promptEntries[i]!, parts);
    }
  }
  if (replyEntries) {
    for (let i = 0; i < replyEntries.length; i += 1) {
      appendRichEntryParts(replyEntries[i]!, parts);
    }
  }

  // Delimit distinct fields with NUL so a query cannot span across field boundaries.
  const corpus = parts.join("\0").toLowerCase();
  turnSearchCorpusCache.set(turn, {
    promptRef: turn.prompt,
    replyRef: turn.reply,
    contentRef: turn.content,
    promptLen,
    replyLen,
    corpus,
  });
  return corpus;
}

function contentBlockMatchesLiteral(block: ContentBlock | undefined, needle: string): boolean {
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

function toolContentMatchesLiteral(tc: ToolContent | undefined, needle: string): boolean {
  if (!tc) return false;
  return (
    (typeof tc.path === "string" && tc.path.toLowerCase().includes(needle)) ||
    (typeof tc.oldText === "string" && tc.oldText.toLowerCase().includes(needle)) ||
    (typeof tc.newText === "string" && tc.newText.toLowerCase().includes(needle))
  );
}

function turnMatchesNormalizedNeedle(turn: CompletedTurn, needle: string): boolean {
  if (!needle) return true;
  if (!needle.includes("\0")) {
    return getTurnSearchCorpus(turn).includes(needle);
  }
  if (turn.prompt.toLowerCase().includes(needle)) return true;
  if (turn.reply.toLowerCase().includes(needle)) return true;
  if (
    turn.content?.prompt?.some(
      (entry) =>
        (typeof entry.notice === "string" && entry.notice.toLowerCase().includes(needle)) ||
        contentBlockMatchesLiteral(entry.content, needle) ||
        toolContentMatchesLiteral(entry.tool_content, needle),
    )
  ) {
    return true;
  }
  if (
    turn.content?.reply?.some(
      (entry) =>
        (typeof entry.notice === "string" && entry.notice.toLowerCase().includes(needle)) ||
        contentBlockMatchesLiteral(entry.content, needle) ||
        toolContentMatchesLiteral(entry.tool_content, needle),
    )
  ) {
    return true;
  }
  return false;
}

/** Returns true when any text, resource, diff, or notice in `turn` matches `query` (case-insensitive). */
export function turnMatchesQuery(turn: CompletedTurn, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return turnMatchesNormalizedNeedle(turn, needle);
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
  const needle = query.trim().toLowerCase();
  const len = turns.length;
  if (!needle) {
    const all = new Array<IndexedTurn>(len);
    for (let index = 0; index < len; index += 1) {
      all[index] = { turn: turns[index]!, index };
    }
    return all;
  }
  const matches: IndexedTurn[] = [];
  for (let index = 0; index < len; index += 1) {
    const turn = turns[index]!;
    if (turnMatchesNormalizedNeedle(turn, needle)) {
      matches.push({ turn, index });
    }
  }
  return matches;
}
