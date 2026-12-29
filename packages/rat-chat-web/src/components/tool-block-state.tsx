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

export function summarizeToolText(text: string): ToolTextSummary {
  const byteSize = new TextEncoder().encode(text).length;
  const formattedSize = formatByteSize(byteSize);
  if (!text) {
    return { lineCount: 0, byteSize: 0, formattedSize: "0 B", preview: "" };
  }

  let lineCount = 1;
  let preview = "";
  let lineStart = 0;

  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text.charCodeAt(i) === 10) {
      if (!preview) {
        const candidate = text.slice(lineStart, i).trim();
        if (candidate) {
          preview = candidate.length > 96 ? `${candidate.slice(0, 95)}…` : candidate;
        }
      }
      if (i < text.length) {
        lineCount += 1;
      }
      lineStart = i + 1;
    }
  }

  return { lineCount, byteSize, formattedSize, preview };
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

export function summarizeTurnMetrics(turn: CompletedTurn): TurnMetrics {
  let tools = 0;
  let diffs = 0;
  let thoughts = 0;
  let attachments = 0;

  for (const entry of turn.content?.prompt ?? []) {
    if (
      entry.content?.type === "image" ||
      entry.content?.type === "resource" ||
      entry.content?.type === "resource_link"
    ) {
      attachments += 1;
    }
  }

  for (const entry of turn.content?.reply ?? []) {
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

  return { tools, diffs, thoughts, attachments };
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
  const toolIndices = visibleTurns
    .filter(({ turn }) => turnHasToolsOrDiffs(turn))
    .map(({ index }) => index);
  if (toolIndices.length === 0) return null;

  if (currentFocused === null) {
    return direction === "next"
      ? toolIndices[0]
      : toolIndices[toolIndices.length - 1];
  }

  if (direction === "next") {
    const next = toolIndices.find((idx) => idx > currentFocused);
    return next ?? toolIndices[0];
  }

  for (let i = toolIndices.length - 1; i >= 0; i--) {
    if (toolIndices[i] < currentFocused) {
      return toolIndices[i];
    }
  }
  return toolIndices[toolIndices.length - 1];
}
