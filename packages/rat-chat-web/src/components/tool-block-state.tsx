import type { CompletedTurn } from "@/api/types";
import { createContext, useContext, useEffect, useState } from "react";

export const TOOL_AUTO_COLLAPSE_LINES = 10;

export interface ToolBlockControl {
  generation: number;
  expanded: boolean | null;
}

const DEFAULT_CONTROL: ToolBlockControl = {
  generation: 0,
  expanded: null,
};

export const ToolBlockControlContext = createContext<ToolBlockControl>(DEFAULT_CONTROL);

export function useGlobalToolExpand(defaultOpen: boolean): [boolean, (next: boolean) => void] {
  const control = useContext(ToolBlockControlContext);
  const [open, setOpen] = useState(defaultOpen);

  useEffect(() => {
    if (control.generation === 0 || control.expanded === null) return;
    setOpen(control.expanded);
  }, [control.generation, control.expanded]);

  return [open, setOpen];
}

export interface ToolTextSummary {
  lineCount: number;
  byteSize: number;
  formattedSize: string;
  preview: string;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isLineWhitespace(code: number): boolean {
  return (
    code === 32 ||
    code === 9 ||
    code === 13 ||
    code === 11 ||
    code === 12 ||
    code === 0x00a0 ||
    code === 0xfeff
  );
}

/**
 * Computes UTF-8 byte length, newline count, and first non-empty trimmed line
 * preview in a single pass without allocating a UTF-8 Uint8Array copy.
 */
export function summarizeToolText(text: string): ToolTextSummary {
  if (!text) {
    return { lineCount: 0, byteSize: 0, formattedSize: "0 B", preview: "" };
  }

  const len = text.length;
  let byteSize = 0;
  let lineCount = 1;
  let preview = "";
  let lineStart = 0;
  let lineHasNonWs = false;

  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      byteSize += 1;
      if (code === 10) {
        if (!preview && lineHasNonWs) {
          const candidate = text.slice(lineStart, i).trim();
          if (candidate) {
            preview = candidate.length > 96 ? `${candidate.slice(0, 95)}…` : candidate;
          }
        }
        lineCount += 1;
        lineStart = i + 1;
        lineHasNonWs = false;
      } else if (!preview && !lineHasNonWs && !isLineWhitespace(code)) {
        lineHasNonWs = true;
      }
    } else if (code < 0x800) {
      byteSize += 2;
      if (!preview && !lineHasNonWs && !isLineWhitespace(code)) {
        lineHasNonWs = true;
      }
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        byteSize += 4;
        i += 1;
      } else {
        byteSize += 3;
      }
      if (!preview) lineHasNonWs = true;
    } else {
      byteSize += 3;
      if (!preview && !lineHasNonWs && !isLineWhitespace(code)) {
        lineHasNonWs = true;
      }
    }
  }

  if (!preview && lineHasNonWs) {
    const candidate = text.slice(lineStart, len).trim();
    if (candidate) {
      preview = candidate.length > 96 ? `${candidate.slice(0, 95)}…` : candidate;
    }
  }

  return {
    lineCount,
    byteSize,
    formattedSize: formatByteSize(byteSize),
    preview,
  };
}

export function shouldAutoCollapseTool(lineCount: number, isStreaming: boolean): boolean {
  return !isStreaming && lineCount > TOOL_AUTO_COLLAPSE_LINES;
}

export interface TurnMetrics {
  tools: number;
  diffs: number;
  thoughts: number;
  attachments: number;
}

interface CachedTurnMetrics {
  contentRef: CompletedTurn["content"];
  promptLen: number;
  replyLen: number;
  metrics: TurnMetrics;
}

const turnMetricsCache = new WeakMap<CompletedTurn, CachedTurnMetrics>();

export function summarizeTurnMetrics(turn: CompletedTurn): TurnMetrics {
  const promptEntries = turn.content?.prompt;
  const replyEntries = turn.content?.reply;
  const promptLen = promptEntries?.length ?? -1;
  const replyLen = replyEntries?.length ?? -1;

  const cached = turnMetricsCache.get(turn);
  if (
    cached &&
    cached.contentRef === turn.content &&
    cached.promptLen === promptLen &&
    cached.replyLen === replyLen
  ) {
    return cached.metrics;
  }

  let tools = 0;
  let diffs = 0;
  let thoughts = 0;
  let attachments = 0;

  if (promptEntries) {
    for (let i = 0; i < promptEntries.length; i += 1) {
      const entry = promptEntries[i]!;
      if (
        entry.content?.type === "image" ||
        entry.content?.type === "resource" ||
        entry.content?.type === "resource_link"
      ) {
        attachments += 1;
      }
    }
  }

  if (replyEntries) {
    for (let i = 0; i < replyEntries.length; i += 1) {
      const entry = replyEntries[i]!;
      if (entry.tool_content) {
        diffs += 1;
      } else if (entry.source === "tool") {
        tools += 1;
      } else if (entry.source === "thought") {
        thoughts += 1;
      } else if (
        entry.content?.type === "image" ||
        entry.content?.type === "resource" ||
        entry.content?.type === "resource_link"
      ) {
        attachments += 1;
      }
    }
  }

  const metrics: TurnMetrics = { tools, diffs, thoughts, attachments };
  turnMetricsCache.set(turn, {
    contentRef: turn.content,
    promptLen,
    replyLen,
    metrics,
  });
  return metrics;
}

export function turnHasToolsOrDiffs(turn: CompletedTurn): boolean {
  const metrics = summarizeTurnMetrics(turn);
  return metrics.tools > 0 || metrics.diffs > 0;
}

export function findNextTurnWithTools(
  visibleTurns: ReadonlyArray<{ turn: CompletedTurn; index: number }>,
  currentFocused: number | null,
  direction: "prev" | "next",
): number | null {
  let first: number | null = null;
  let last: number | null = null;
  let firstAfter: number | null = null;
  let lastBefore: number | null = null;

  for (let i = 0; i < visibleTurns.length; i += 1) {
    const item = visibleTurns[i]!;
    if (!turnHasToolsOrDiffs(item.turn)) continue;
    const idx = item.index;
    if (first === null) first = idx;
    last = idx;
    if (currentFocused !== null) {
      if (firstAfter === null && idx > currentFocused) {
        firstAfter = idx;
      }
      if (idx < currentFocused) {
        lastBefore = idx;
      }
    }
  }

  if (first === null || last === null) return null;
  if (currentFocused === null) {
    return direction === "next" ? first : last;
  }
  return direction === "next" ? (firstAfter ?? first) : (lastBefore ?? last);
}
