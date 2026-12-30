import type { JournalTurn } from "./journal";

export const MAX_QUERY_CHARS = 200;
export const MAX_QUERY_TERMS = 8;
/** How much text to scan before other requests get a turn. */
const YIELD_AFTER_CHARS = 4 * 1024 * 1024;
const SNIPPET_LEAD = 60;
const SNIPPET_TAIL = 140;
const QUERY_TOKEN_RE = /"([^"]*)"?|[^\s"]+/g;
const REGEX_ESCAPE_RE = /[\\^$.*+?()[\]{}|/]/g;
const WHITESPACE_RE = /\s+/g;
const CONTROL_WS_RE = /[\s\p{Cc}]+/gu;
// Printable single-token ASCII without I/K/S (which participate in Unicode `/iu`
// non-ASCII case folds such as U+017F `ſ` -> `s` and U+212A `K` -> `k`).
const ASCII_FOLD_SAFE_RE = /^[\x21-\x7e]+$/;
const UNICODE_FOLD_LETTERS_RE = /[iks]/i;

export interface SearchHit {
  /** Position in the session's history, counted from 0. */
  turn: number;
  field: "prompt" | "reply";
  snippet: string;
  /** `[start, end)` pairs in `snippet`, in UTF-16 units. */
  highlights: Array<[number, number]>;
}

export interface SearchTerm {
  test: RegExp;
  all: RegExp;
  /** Lowercased literal needle when ASCII case-folding is 100% equivalent to `/iu`. */
  asciiLower?: string;
}

export interface SessionMatches {
  /** How many turns match, which can be more than the hits returned. */
  matches: number;
  /** Newest turn first. */
  hits: SearchHit[];
}

export class QueryError extends Error {}

/** Splits a query into words and "quoted phrases". A turn must contain all of them. */
export function parseSearchQuery(query: string): SearchTerm[] {
  if (query.length > MAX_QUERY_CHARS) {
    throw new QueryError(`The search is limited to ${MAX_QUERY_CHARS} characters.`);
  }
  const words = new Set<string>();
  // A phrase that is still being typed has no closing quote yet.
  for (const match of query.matchAll(QUERY_TOKEN_RE)) {
    const word = (match[1] ?? match[0]).trim();
    if (word && word !== '"') words.add(word);
  }
  if (words.size === 0) throw new QueryError("Enter something to search for.");
  if (words.size > MAX_QUERY_TERMS) throw new QueryError(`Search for at most ${MAX_QUERY_TERMS} terms.`);
  return [...words].map((word) => {
    const source = word.replace(REGEX_ESCAPE_RE, "\\$&").replace(WHITESPACE_RE, "\\s+");
    const asciiLower =
      ASCII_FOLD_SAFE_RE.test(word) && !UNICODE_FOLD_LETTERS_RE.test(word)
        ? word.toLowerCase()
        : undefined;
    return {
      test: new RegExp(source, "iu"),
      all: new RegExp(source, "giu"),
      ...(asciiLower !== undefined && { asciiLower }),
    };
  });
}

function asciiIndexOfFold(haystack: string, lowerNeedle: string): number {
  const nLen = lowerNeedle.length;
  const limit = haystack.length - nLen;
  if (limit < 0) return -1;
  const first = lowerNeedle.charCodeAt(0);
  const firstUpper = first >= 0x61 && first <= 0x7a ? first - 32 : first;
  outer: for (let i = 0; i <= limit; i += 1) {
    const c0 = haystack.charCodeAt(i);
    if (c0 !== first && c0 !== firstUpper) continue;
    for (let j = 1; j < nLen; j += 1) {
      let ch = haystack.charCodeAt(i + j);
      if (ch >= 0x41 && ch <= 0x5a) ch += 32;
      if (ch !== lowerNeedle.charCodeAt(j)) continue outer;
    }
    return i;
  }
  return -1;
}

function testTerm(term: SearchTerm, text: string): boolean {
  if (term.asciiLower !== undefined) {
    return asciiIndexOfFold(text, term.asciiLower) >= 0;
  }
  return term.test.test(text);
}

function findTermSpan(
  term: SearchTerm,
  text: string,
): { index: number; length: number } | null {
  if (term.asciiLower !== undefined) {
    const index = asciiIndexOfFold(text, term.asciiLower);
    return index < 0 ? null : { index, length: term.asciiLower.length };
  }
  const match = term.test.exec(text);
  return match === null ? null : { index: match.index, length: match[0].length };
}

function onBoundary(text: string, index: number): number {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff ? index - 1 : index;
}

/** One line of text around a match. */
export function makeSnippet(
  text: string,
  at: number,
  length: number,
  terms: SearchTerm[],
): Pick<SearchHit, "snippet" | "highlights"> {
  const start = onBoundary(text, Math.max(0, at - SNIPPET_LEAD));
  const end = onBoundary(text, Math.min(text.length, at + Math.min(length, MAX_QUERY_CHARS) + SNIPPET_TAIL));
  // Control characters go too: a reply can hold terminal escape sequences.
  const line = text.slice(start, end).replace(CONTROL_WS_RE, " ").trim();
  const snippet = `${start > 0 ? "…" : ""}${line}${end < text.length ? "…" : ""}`;

  const found: Array<[number, number]> = [];
  for (let i = 0; i < terms.length; i += 1) {
    const re = terms[i].all;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(snippet)) !== null) {
      found.push([m.index, m.index + m[0].length]);
      if (m[0].length === 0) re.lastIndex += 1;
    }
  }
  found.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const highlights: Array<[number, number]> = [];
  for (const [from, to] of found) {
    const last = highlights[highlights.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else highlights.push([from, to]);
  }
  return { snippet, highlights };
}

function matchTurnHit(
  turn: JournalTurn,
  index: number,
  terms: SearchTerm[],
): SearchHit | null {
  let promptMatches = 0;
  let promptIndex = Infinity;
  let promptLength = 0;
  let replyMatches = 0;
  let replyIndex = Infinity;
  let replyLength = 0;

  for (let i = 0; i < terms.length; i += 1) {
    const term = terms[i];
    const inPrompt = findTermSpan(term, turn.prompt);
    const inReply = findTermSpan(term, turn.reply);
    if (inPrompt === null && inReply === null) return null;
    if (inPrompt !== null) {
      promptMatches += 1;
      if (inPrompt.index < promptIndex) {
        promptIndex = inPrompt.index;
        promptLength = inPrompt.length;
      }
    }
    if (inReply !== null) {
      replyMatches += 1;
      if (inReply.index < replyIndex) {
        replyIndex = inReply.index;
        replyLength = inReply.length;
      }
    }
  }

  const field = replyMatches > promptMatches ? "reply" : "prompt";
  const firstIndex = field === "reply" ? replyIndex : promptIndex;
  const firstLength = field === "reply" ? replyLength : promptLength;
  return {
    turn: index,
    field,
    ...makeSnippet(turn[field], firstIndex, firstLength, terms),
  };
}

/** Counts scanned text across sessions and lets other requests run in between. */
export function createYielder(): (chars: number) => Promise<void> | undefined {
  let scanned = 0;
  return (chars) => {
    scanned += chars;
    if (scanned < YIELD_AFTER_CHARS) return undefined;
    scanned = 0;
    return new Promise((resolve) => setImmediate(resolve));
  };
}

export async function searchTurns(
  turns: readonly JournalTurn[],
  terms: SearchTerm[],
  maxHits: number,
  pause: ReturnType<typeof createYielder> = createYielder(),
): Promise<SessionMatches> {
  const result: SessionMatches = { matches: 0, hits: [] };
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (result.hits.length < maxHits) {
      const hit = matchTurnHit(turn, index, terms);
      if (hit !== null) {
        result.matches += 1;
        result.hits.push(hit);
      }
    } else {
      let matched = true;
      for (let t = 0; t < terms.length; t += 1) {
        const term = terms[t];
        if (!testTerm(term, turn.prompt) && !testTerm(term, turn.reply)) {
          matched = false;
          break;
        }
      }
      if (matched) result.matches += 1;
    }
    const wait = pause(turn.prompt.length + turn.reply.length);
    if (wait) await wait;
  }
  return result;
}

export interface SearchSource {
  id: string;
  updatedAtMs: number;
  read: () => Promise<readonly JournalTurn[]>;
}

export interface SearchResults {
  results: Array<SessionMatches & { id: string; updatedAtMs: number }>;
  /** Older sessions match as well. */
  more: boolean;
}

/** Searches the most recently used sessions first and stops once `limit` of them match. */
export async function searchSources(
  sources: SearchSource[],
  terms: SearchTerm[],
  options: { limit: number; hits: number; signal?: AbortSignal },
): Promise<SearchResults> {
  const pause = createYielder();
  const results: SearchResults["results"] = [];
  const recent = [...sources].sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.id.localeCompare(b.id));
  for (const source of recent) {
    // The client typed on; nobody is waiting for this answer.
    if (options.signal?.aborted) break;
    const found = await searchTurns(await source.read(), terms, options.hits, pause);
    if (found.matches === 0) continue;
    if (results.length === options.limit) return { results, more: true };
    results.push({ id: source.id, updatedAtMs: source.updatedAtMs, ...found });
  }
  return { results, more: false };
}
