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

type BaseTurnUsage = Omit<TurnUsageMetrics, "durationMs">;

interface CachedBaseTurnUsage {
  promptRef: string;
  replyRef: string;
  contentRef: CompletedTurn["content"];
  promptLen: number;
  replyLen: number;
  usage: BaseTurnUsage;
}

const DURATION_STORAGE_PREFIX = "rat_turn_durations:";
const MAX_STORED_DURATIONS = 500;

// ASCII character classes: 0 = punctuation/other, 1 = whitespace, 2 = word ([0-9A-Za-z_]).
const ASCII_CHAR_CLASS = (() => {
  const table = new Uint8Array(128);
  table[9] = 1;
  table[10] = 1;
  table[13] = 1;
  table[32] = 1;
  for (let c = 48; c <= 57; c += 1) table[c] = 2;
  for (let c = 65; c <= 90; c += 1) table[c] = 2;
  for (let c = 97; c <= 122; c += 1) table[c] = 2;
  table[95] = 2;
  return table;
})();

const baseTurnUsageCache = new WeakMap<CompletedTurn, CachedBaseTurnUsage>();

function isCjkOrSymbol(code: number): boolean {
  return (
    code >= 0x3000 &&
    (code <= 0x9fff || code >= 0xd800 || (code >= 0xac00 && code <= 0xd7af))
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
    if (code < 128) {
      const cls = ASCII_CHAR_CLASS[code];
      if (cls === 1) {
        i += 1;
        continue;
      }
      if (cls === 2) {
        const start = i;
        i += 1;
        while (i < len) {
          const next = text.charCodeAt(i);
          if (next >= 128 || ASCII_CHAR_CLASS[next] !== 2) break;
          i += 1;
        }
        const runLen = i - start;
        tokens += runLen <= 4 ? 1 : (runLen + 3) >> 2;
        continue;
      }
    } else if (isCjkOrSymbol(code)) {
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
    while (i < len) {
      const next = text.charCodeAt(i);
      if (next < 128) {
        if (ASCII_CHAR_CLASS[next] !== 0) break;
      } else if (isCjkOrSymbol(next)) {
        break;
      }
      i += 1;
    }
    tokens += (i - start + 1) >> 1;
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

function getBaseTurnUsage(turn: CompletedTurn): BaseTurnUsage {
  const promptEntries = turn.content?.prompt;
  const replyEntries = turn.content?.reply;
  const promptLen = promptEntries?.length ?? -1;
  const replyLen = replyEntries?.length ?? -1;

  const cached = baseTurnUsageCache.get(turn);
  if (
    cached &&
    cached.promptRef === turn.prompt &&
    cached.replyRef === turn.reply &&
    cached.contentRef === turn.content &&
    cached.promptLen === promptLen &&
    cached.replyLen === replyLen
  ) {
    return cached.usage;
  }

  let promptTokens = estimateTokenCount(turn.prompt);
  if (promptEntries) {
    for (let i = 0; i < promptEntries.length; i += 1) {
      promptTokens += entryTextTokens(promptEntries[i]!);
    }
  }

  let replyTokens = 0;
  let thoughtTokens = 0;
  let toolTokens = 0;
  let codeBlocks = 0;

  if (replyEntries && replyEntries.length > 0) {
    for (let i = 0; i < replyEntries.length; i += 1) {
      const entry = replyEntries[i]!;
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

  const usage: BaseTurnUsage = {
    promptTokens,
    replyTokens,
    thoughtTokens,
    toolTokens,
    totalTokens: promptTokens + replyTokens + thoughtTokens + toolTokens,
    codeBlocks,
  };

  baseTurnUsageCache.set(turn, {
    promptRef: turn.prompt,
    replyRef: turn.reply,
    contentRef: turn.content,
    promptLen,
    replyLen,
    usage,
  });

  return usage;
}

export function summarizeTurnUsage(
  turn: CompletedTurn,
  durationMs?: number | null,
): TurnUsageMetrics {
  const base = getBaseTurnUsage(turn);
  const normalizedDuration =
    typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
      ? durationMs
      : null;

  return {
    promptTokens: base.promptTokens,
    replyTokens: base.replyTokens,
    thoughtTokens: base.thoughtTokens,
    toolTokens: base.toolTokens,
    totalTokens: base.totalTokens,
    codeBlocks: base.codeBlocks,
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
    const base = getBaseTurnUsage(turns[i]!);
    totalTokens += base.totalTokens;
    promptTokens += base.promptTokens;
    outputTokens += base.replyTokens + base.thoughtTokens;
    const duration = durations?.get(i);
    if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) {
      totalDurationMs += duration;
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
