import type { CompletedTurn, RichEntry } from "@/api/types";
import type { LiveTurnView } from "./chat-state";

export interface TurnUsageMetrics {
  promptTokens: number;
  replyTokens: number;
  thoughtTokens: number;
  toolTokens: number;
  totalTokens: number;
  codeBlocks: number;
  durationMs: number | null;
}

export interface LiveTurnUsage {
  replyTokens: number;
  thoughtTokens: number;
  toolTokens: number;
  outputTokens: number;
}

export interface SessionUsageSummary {
  totalTokens: number;
  promptTokens: number;
  outputTokens: number;
  totalDurationMs: number;
  timedTurns: number;
}

const DURATION_STORAGE_PREFIX = "rat_turn_durations:";
const MAX_STORED_DURATIONS = 500;

function isWordChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 // _
  );
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isCjkOrSymbol(code: number): boolean {
  return (
    (code >= 0x3000 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    code >= 0xd800
  );
}

/**
 * Lightweight single-pass BPE token estimator.
 * Approximates cl100k/o200k tokenization across prose, code, and CJK text
 * without allocating regex match arrays.
 */
export function estimateTokenCount(text: string | null | undefined): number {
  if (!text) return 0;
  let tokens = 0;
  let i = 0;
  const len = text.length;

  while (i < len) {
    const code = text.charCodeAt(i);
    if (isWhitespace(code)) {
      i += 1;
      continue;
    }
    if (isWordChar(code)) {
      const start = i;
      i += 1;
      while (i < len && isWordChar(text.charCodeAt(i))) {
        i += 1;
      }
      const runLen = i - start;
      tokens += runLen <= 4 ? 1 : Math.ceil(runLen / 4);
      continue;
    }
    if (isCjkOrSymbol(code)) {
      // Surrogate pairs count as one astral glyph (~2 tokens).
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
        tokens += 2;
        i += 2;
      } else {
        tokens += 1;
        i += 1;
      }
      continue;
    }
    // Punctuation / operator runs (code syntax) typically pack ~2 chars/token.
    const start = i;
    i += 1;
    while (
      i < len &&
      !isWhitespace(text.charCodeAt(i)) &&
      !isWordChar(text.charCodeAt(i)) &&
      !isCjkOrSymbol(text.charCodeAt(i))
    ) {
      i += 1;
    }
    tokens += Math.ceil((i - start) / 2);
  }

  return tokens;
}

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "~0 tok";
  if (tokens < 1000) return `~${Math.round(tokens)} tok`;
  if (tokens < 100_000) return `~${(tokens / 1000).toFixed(1)}k tok`;
  if (tokens < 1_000_000) return `~${Math.round(tokens / 1000)}k tok`;
  return `~${(tokens / 1_000_000).toFixed(2)}M tok`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) {
    return `${totalSec.toFixed(1)}s`;
  }
  const wholeSec = Math.floor(totalSec);
  const hours = Math.floor(wholeSec / 3600);
  const mins = Math.floor((wholeSec % 3600) / 60);
  const secs = wholeSec % 60;
  if (hours > 0) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function formatTokenRate(tokens: number, durationMs: number): string | null {
  if (!Number.isFinite(tokens) || !Number.isFinite(durationMs)) return null;
  if (durationMs < 400 || tokens < 4) return null;
  const rate = Math.round((tokens * 1000) / durationMs);
  if (rate <= 0) return null;
  return `${rate} tok/s`;
}

export function countFencedCodeBlocks(text: string): number {
  if (!text || !text.includes("```")) return 0;
  let fences = 0;
  let lineStart = true;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (lineStart) {
      if (ch === 32 || ch === 9) continue;
      if (
        ch === 96 &&
        text.charCodeAt(i + 1) === 96 &&
        text.charCodeAt(i + 2) === 96
      ) {
        fences += 1;
      }
      lineStart = false;
    }
    if (ch === 10) {
      lineStart = true;
    }
  }
  return Math.floor(fences / 2);
}

function entryTextTokens(entry: RichEntry): number {
  if (entry.content?.type === "text" && typeof entry.content.text === "string") {
    return estimateTokenCount(entry.content.text);
  }
  if (entry.content?.type === "resource") {
    const resource =
      (entry.content.resource as { text?: string } | undefined) ?? entry.content;
    if (typeof resource.text === "string") {
      return estimateTokenCount(resource.text);
    }
  }
  if (entry.tool_content) {
    return (
      estimateTokenCount(entry.tool_content.oldText) +
      estimateTokenCount(entry.tool_content.newText)
    );
  }
  return 0;
}

export function summarizeTurnUsage(
  turn: CompletedTurn,
  durationMs?: number | null,
): TurnUsageMetrics {
  let promptTokens = estimateTokenCount(turn.prompt);
  for (const entry of turn.content?.prompt ?? []) {
    promptTokens += entryTextTokens(entry);
  }

  let replyTokens = 0;
  let thoughtTokens = 0;
  let toolTokens = 0;
  let codeBlocks = 0;

  if (turn.content?.reply?.length) {
    for (const entry of turn.content.reply) {
      if (entry.tool_content) {
        toolTokens += entryTextTokens(entry);
      } else if (entry.source === "thought") {
        thoughtTokens += entryTextTokens(entry);
      } else if (entry.source === "tool") {
        toolTokens += entryTextTokens(entry);
      } else {
        replyTokens += entryTextTokens(entry);
        if (entry.content?.type === "text" && typeof entry.content.text === "string") {
          codeBlocks += countFencedCodeBlocks(entry.content.text);
        }
      }
    }
  } else if (turn.reply) {
    replyTokens = estimateTokenCount(turn.reply);
    codeBlocks = countFencedCodeBlocks(turn.reply);
  }

  const normalizedDuration =
    typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
      ? durationMs
      : null;

  return {
    promptTokens,
    replyTokens,
    thoughtTokens,
    toolTokens,
    totalTokens: promptTokens + replyTokens + thoughtTokens + toolTokens,
    codeBlocks,
    durationMs: normalizedDuration,
  };
}

export function summarizeLiveTurnUsage(liveTurn: LiveTurnView): LiveTurnUsage {
  let replyTokens = estimateTokenCount(liveTurn.assistantText);
  let thoughtTokens = 0;
  let toolTokens = 0;

  for (const thought of liveTurn.thoughts) {
    thoughtTokens += estimateTokenCount(thought);
  }

  for (const block of liveTurn.richBlocks) {
    if (block.tool_content || block.source === "tool") {
      toolTokens += entryTextTokens(block);
    } else if (block.source === "thought") {
      thoughtTokens += entryTextTokens(block);
    } else {
      replyTokens += entryTextTokens(block);
    }
  }

  for (const tool of liveTurn.tools) {
    if (typeof tool.rawOutput === "string") {
      toolTokens += estimateTokenCount(tool.rawOutput);
    }
    for (const tc of tool.content ?? []) {
      toolTokens += estimateTokenCount(tc.oldText) + estimateTokenCount(tc.newText);
    }
  }

  return {
    replyTokens,
    thoughtTokens,
    toolTokens,
    outputTokens: replyTokens + thoughtTokens,
  };
}

export function summarizeSessionUsage(
  turns: readonly CompletedTurn[],
  durations?: ReadonlyMap<number, number>,
): SessionUsageSummary {
  let totalTokens = 0;
  let promptTokens = 0;
  let outputTokens = 0;
  let totalDurationMs = 0;
  let timedTurns = 0;

  for (let i = 0; i < turns.length; i += 1) {
    const duration = durations?.get(i);
    const usage = summarizeTurnUsage(turns[i], duration);
    totalTokens += usage.totalTokens;
    promptTokens += usage.promptTokens;
    outputTokens += usage.replyTokens + usage.thoughtTokens;
    if (usage.durationMs !== null) {
      totalDurationMs += usage.durationMs;
      timedTurns += 1;
    }
  }

  return {
    totalTokens,
    promptTokens,
    outputTokens,
    totalDurationMs,
    timedTurns,
  };
}

export function turnDurationsStorageKey(session?: string | null): string {
  return `${DURATION_STORAGE_PREFIX}${session || "default"}`;
}

export function loadStoredTurnDurations(session?: string | null): Map<number, number> {
  const result = new Map<number, number>();
  if (typeof window === "undefined") return result;
  try {
    const raw = window.sessionStorage?.getItem(turnDurationsStorageKey(session));
    if (!raw) return result;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const idx = Number(k);
      if (
        Number.isInteger(idx) &&
        idx >= 0 &&
        typeof v === "number" &&
        Number.isFinite(v) &&
        v >= 0
      ) {
        result.set(idx, v);
      }
    }
  } catch {
    // Ignore restricted storage or malformed payloads
  }
  return result;
}

export function saveStoredTurnDurations(
  session: string | null | undefined,
  durations: ReadonlyMap<number, number>,
): void {
  if (typeof window === "undefined") return;
  try {
    const entries = Array.from(durations.entries()).slice(-MAX_STORED_DURATIONS);
    const payload: Record<string, number> = {};
    for (const [idx, ms] of entries) {
      payload[String(idx)] = Math.round(ms);
    }
    window.sessionStorage?.setItem(
      turnDurationsStorageKey(session),
      JSON.stringify(payload),
    );
  } catch {
    // Ignore storage quota or security restrictions
  }
}
