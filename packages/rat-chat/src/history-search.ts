import type { JournalTurn } from "./journal";

export const MAX_QUERY_CHARS = 200;
export const MAX_QUERY_TERMS = 8;
/** How much text to scan before other requests get a turn. */
const YIELD_AFTER_CHARS = 4 * 1024 * 1024;
const SNIPPET_LEAD = 60;
const SNIPPET_TAIL = 140;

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
  for (const match of query.matchAll(/"([^"]*)"?|[^\s"]+/g)) {
    const word = (match[1] ?? match[0]).trim();
    if (word && word !== '"') words.add(word);
  }
  if (words.size === 0) throw new QueryError("Enter something to search for.");
  if (words.size > MAX_QUERY_TERMS) throw new QueryError(`Search for at most ${MAX_QUERY_TERMS} terms.`);
  return [...words].map((word) => {
    const source = word.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&").replace(/\s+/g, "\\s+");
    return { test: new RegExp(source, "iu"), all: new RegExp(source, "giu") };
  });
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
  const line = text.slice(start, end).replace(/[\s\p{Cc}]+/gu, " ").trim();
  const snippet = `${start > 0 ? "…" : ""}${line}${end < text.length ? "…" : ""}`;

  const found = terms
    .flatMap((term) => [...snippet.matchAll(term.all)].map((m): [number, number] => [m.index, m.index + m[0].length]))
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const highlights: Array<[number, number]> = [];
  for (const [from, to] of found) {
    const last = highlights[highlights.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else highlights.push([from, to]);
  }
  return { snippet, highlights };
}

function hitFor(turn: JournalTurn, index: number, terms: SearchTerm[]): SearchHit {
  const found = (text: string) => terms.map((term) => term.test.exec(text)).filter((match) => match !== null);
  const inPrompt = found(turn.prompt);
  const inReply = found(turn.reply);
  const field = inReply.length > inPrompt.length ? "reply" : "prompt";
  const first = (field === "reply" ? inReply : inPrompt).reduce((a, b) => (b.index < a.index ? b : a));
  return { turn: index, field, ...makeSnippet(turn[field], first.index, first[0].length, terms) };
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
    if (terms.every((term) => term.test.test(turn.prompt) || term.test.test(turn.reply))) {
      result.matches += 1;
      if (result.hits.length < maxHits) result.hits.push(hitFor(turn, index, terms));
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
