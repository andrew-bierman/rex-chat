export interface DiffLine {
  kind: "context" | "add" | "remove";
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface DiffGap {
  kind: "gap";
  startOldLine: number;
  startNewLine: number;
  lines: DiffLine[];
}

export interface DiffChangeBlock {
  kind: "block";
  lines: DiffLine[];
}

export type DiffSegment = DiffGap | DiffChangeBlock;

export interface ComputedDiff {
  lines: DiffLine[];
  segments: DiffSegment[];
  added: number;
  removed: number;
  truncated: boolean;
}

const MAX_CACHE_ENTRIES = 128;
const MAX_LCS_CELLS = 250_000;
const CONTEXT_LINES = 3;

interface CacheEntry {
  oldText: string;
  newText: string;
  diff: ComputedDiff;
}

const diffCache = new Map<string, CacheEntry>();

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function buildSegments(lines: DiffLine[]): DiffSegment[] {
  if (lines.length === 0) return [];
  const hasChanges = lines.some((line) => line.kind !== "context");
  if (!hasChanges) {
    return [{ kind: "block", lines }];
  }

  const keep = new Uint8Array(lines.length);
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].kind !== "context") {
      const start = Math.max(0, i - CONTEXT_LINES);
      const end = Math.min(lines.length - 1, i + CONTEXT_LINES);
      for (let j = start; j <= end; j += 1) {
        keep[j] = 1;
      }
    }
  }

  const segments: DiffSegment[] = [];
  let i = 0;
  while (i < lines.length) {
    if (keep[i] === 1) {
      const blockLines: DiffLine[] = [];
      while (i < lines.length && keep[i] === 1) {
        blockLines.push(lines[i]);
        i += 1;
      }
      segments.push({ kind: "block", lines: blockLines });
    } else {
      const gapLines: DiffLine[] = [];
      while (i < lines.length && keep[i] === 0) {
        gapLines.push(lines[i]);
        i += 1;
      }
      // Don't collapse a 1-2 line gap; showing 2 lines is cleaner than a 1-line expand button.
      if (gapLines.length <= 2) {
        const prev = segments[segments.length - 1];
        if (prev && prev.kind === "block") {
          prev.lines.push(...gapLines);
        } else {
          segments.push({ kind: "block", lines: gapLines });
        }
      } else {
        segments.push({
          kind: "gap",
          startOldLine: gapLines[0].oldLine ?? 1,
          startNewLine: gapLines[0].newLine ?? 1,
          lines: gapLines,
        });
      }
    }
  }
  return segments;
}

function computeRawDiff(oldText: string, newText: string): ComputedDiff {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);

  if (oldLines.length === 0 && newLines.length === 0) {
    return { lines: [], segments: [], added: 0, removed: 0, truncated: false };
  }

  // Trim common prefix and suffix to shrink the LCS matrix dramatically.
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] ===
      newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);

  const result: DiffLine[] = [];
  let added = 0;
  let removed = 0;
  let truncated = false;

  for (let i = 0; i < prefix; i += 1) {
    result.push({
      kind: "context",
      text: oldLines[i],
      oldLine: i + 1,
      newLine: i + 1,
    });
  }

  const m = midOld.length;
  const n = midNew.length;

  if (m === 0 && n === 0) {
    // Identical inputs
  } else if (m === 0) {
    for (let j = 0; j < n; j += 1) {
      added += 1;
      result.push({
        kind: "add",
        text: midNew[j],
        oldLine: null,
        newLine: prefix + j + 1,
      });
    }
  } else if (n === 0) {
    for (let i = 0; i < m; i += 1) {
      removed += 1;
      result.push({
        kind: "remove",
        text: midOld[i],
        oldLine: prefix + i + 1,
        newLine: null,
      });
    }
  } else if (m * n > MAX_LCS_CELLS) {
    // Bounded fallback for huge edits so the browser never stalls.
    truncated = true;
    for (let i = 0; i < m; i += 1) {
      removed += 1;
      result.push({
        kind: "remove",
        text: midOld[i],
        oldLine: prefix + i + 1,
        newLine: null,
      });
    }
    for (let j = 0; j < n; j += 1) {
      added += 1;
      result.push({
        kind: "add",
        text: midNew[j],
        oldLine: null,
        newLine: prefix + j + 1,
      });
    }
  } else {
    const stride = n + 1;
    const dp = new Int32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i -= 1) {
      const rowOffset = i * stride;
      const nextRowOffset = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midOld[i] === midNew[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        result.push({
          kind: "context",
          text: midOld[i],
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
        });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
        removed += 1;
        result.push({
          kind: "remove",
          text: midOld[i],
          oldLine: prefix + i + 1,
          newLine: null,
        });
        i += 1;
      } else {
        added += 1;
        result.push({
          kind: "add",
          text: midNew[j],
          oldLine: null,
          newLine: prefix + j + 1,
        });
        j += 1;
      }
    }
    while (i < m) {
      removed += 1;
      result.push({
        kind: "remove",
        text: midOld[i],
        oldLine: prefix + i + 1,
        newLine: null,
      });
      i += 1;
    }
    while (j < n) {
      added += 1;
      result.push({
        kind: "add",
        text: midNew[j],
        oldLine: null,
        newLine: prefix + j + 1,
      });
      j += 1;
    }
  }

  for (let k = 0; k < suffix; k += 1) {
    const oldIdx = oldLines.length - suffix + k;
    const newIdx = newLines.length - suffix + k;
    result.push({
      kind: "context",
      text: oldLines[oldIdx],
      oldLine: oldIdx + 1,
      newLine: newIdx + 1,
    });
  }

  return {
    lines: result,
    segments: buildSegments(result),
    added,
    removed,
    truncated,
  };
}

function fastHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${text.length}:${(h >>> 0).toString(36)}`;
}

export function computeLineDiff(
  oldText: string | undefined,
  newText: string | undefined,
): ComputedDiff {
  const oldVal = oldText ?? "";
  const newVal = newText ?? "";
  const key = `${fastHash(oldVal)}|${fastHash(newVal)}`;
  const cached = diffCache.get(key);
  if (cached && cached.oldText === oldVal && cached.newText === newVal) {
    // Refresh LRU order
    diffCache.delete(key);
    diffCache.set(key, cached);
    return cached.diff;
  }

  const diff = computeRawDiff(oldVal, newVal);
  if (diffCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = diffCache.keys().next().value;
    if (oldestKey !== undefined) {
      diffCache.delete(oldestKey);
    }
  }
  diffCache.set(key, { oldText: oldVal, newText: newVal, diff });
  return diff;
}

export function formatUnifiedDiffText(diff: ComputedDiff, path?: string): string {
  const header = path ? [`--- a/${path}`, `+++ b/${path}`] : [];
  const body = diff.lines.map((line) => {
    const prefix =
      line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " ";
    return `${prefix}${line.text}`;
  });
  return [...header, ...body].join("\n");
}

export function clearDiffCacheForTest(): void {
  diffCache.clear();
}
