import {
  parseSearchQuery,
  QueryError,
  searchSources,
  type SearchSource,
} from "./history-search";
import { jsonResponse } from "./http";
import { JournalStore, type JournalTurn } from "./journal";
import type { HistoryPageResponse, SearchResponse, SessionSummary } from "./service-types";
import type { SessionController } from "./session-controller";

const MAX_SESSIONS = 50;
const HITS_PER_SESSION = 3;
const MAX_HITS_ONE_SESSION = 50;
const MAX_PAGE_TURNS = 200;
/** One reply can be 1 MiB, so a page is bounded by its text as well. */
const MAX_PAGE_CHARS = 4 * 1024 * 1024;
const STAT_CONCURRENCY = 16;
const WHOLE_NUMBER_RE = /^\d{1,9}$/;

function isSafeSessionId(id: string): boolean {
  return (
    id.length > 0 &&
    id !== "." &&
    id !== ".." &&
    !id.includes("/") &&
    !id.includes("\\") &&
    !id.includes("\0")
  );
}

export interface HistoryDeps {
  demo: boolean;
  sessionsDir: string;
  controllers: ReadonlyMap<string, SessionController>;
  listSessionIds: () => string[] | null;
  describeSession: (id: string) => SessionSummary;
}

export interface HistoryRoutes {
  search(params: URLSearchParams, signal?: AbortSignal): Promise<Response>;
  page(id: string, params: URLSearchParams): Promise<Response>;
}

/** A whole number from the query string, or null when it is not one within the range. */
function numberParam(params: URLSearchParams, name: string, fallback: number, min: number, max: number): number | null {
  const raw = params.get(name);
  if (raw === null) return fallback;
  if (!WHOLE_NUMBER_RE.test(raw)) return null;
  const value = Number(raw);
  return value >= min && value <= max ? value : null;
}

/**
 * Serves saved history from the journals on disk. It never asks an owner, so
 * it covers chats whose owner has exited and cannot be held up by one that hangs.
 */
export function createHistoryRoutes(deps: HistoryDeps): HistoryRoutes {
  const { demo, sessionsDir, controllers, listSessionIds, describeSession } = deps;
  const journals = new JournalStore(sessionsDir);

  async function turnsOf(id: string): Promise<readonly JournalTurn[] | null> {
    const saved = demo ? null : await journals.read(id);
    return saved?.turns ?? controllers.get(id)?.snapshot().history ?? null;
  }

  async function sourceForId(id: string): Promise<SearchSource | null> {
    const updatedAtMs = demo ? Date.parse(describeSession(id).last_activity_at) : await journals.updatedAt(id);
    return updatedAtMs === null ? null : { id, updatedAtMs, read: async () => (await turnsOf(id)) ?? [] };
  }

  async function sources(only: string | null): Promise<SearchSource[]> {
    if (only !== null) {
      if (!isSafeSessionId(only)) return [];
      if (demo && !controllers.has(only)) return [];
      const single = await sourceForId(only);
      return single === null ? [] : [single];
    }
    const ids = demo ? [...controllers.keys()] : (listSessionIds() ?? []);
    if (!demo) journals.retain(new Set(ids));
    if (ids.length === 0) return [];
    const slots = new Array<SearchSource | null>(ids.length).fill(null);
    let nextIndex = 0;
    const workerCount = Math.min(STAT_CONCURRENCY, ids.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextIndex < ids.length) {
          const idx = nextIndex++;
          slots[idx] = await sourceForId(ids[idx]!);
        }
      }),
    );
    const out: SearchSource[] = [];
    for (let i = 0; i < slots.length; i += 1) {
      const src = slots[i];
      if (src !== null) out.push(src);
    }
    return out;
  }

  return {
    async search(params, signal) {
      const query = params.get("q") ?? "";
      const only = params.get("session");
      const limit = numberParam(params, "limit", 20, 1, MAX_SESSIONS);
      if (limit === null) return jsonResponse(400, { error: `limit must be from 1 to ${MAX_SESSIONS}.` });
      let terms: ReturnType<typeof parseSearchQuery>;
      try {
        terms = parseSearchQuery(query);
      } catch (err) {
        if (err instanceof QueryError) return jsonResponse(400, { error: err.message });
        throw err;
      }
      const hits = only === null ? HITS_PER_SESSION : MAX_HITS_ONE_SESSION;
      const { results, more } = await searchSources(await sources(only), terms, { limit, hits, signal });
      const body: SearchResponse = {
        query,
        results: results.map(({ id, updatedAtMs, matches, hits: found }) => {
          const session = describeSession(id);
          // Without an owner, the journal is the best record of the last activity.
          if (!controllers.has(id)) session.last_activity_at = new Date(updatedAtMs).toISOString();
          return { session, matches, hits: found };
        }),
        more,
      };
      return jsonResponse(200, body);
    },

    async page(id, params) {
      const limit = numberParam(params, "limit", 50, 1, MAX_PAGE_TURNS);
      if (limit === null) return jsonResponse(400, { error: `limit must be from 1 to ${MAX_PAGE_TURNS}.` });
      const before = numberParam(params, "before", Number.MAX_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER);
      if (before === null) return jsonResponse(400, { error: "before must be a turn number." });
      const turns = await turnsOf(id);
      if (!turns) return jsonResponse(404, { error: `Session "${id}" has no history.` });

      const end = Math.min(before, turns.length);
      let from = end;
      let chars = 0;
      while (from > 0 && end - from < limit) {
        const turn = turns[from - 1];
        chars += turn.prompt.length + turn.reply.length;
        // Always return at least one turn, or a client could never get past it.
        if (chars > MAX_PAGE_CHARS && from < end) break;
        from -= 1;
      }
      const pageTurns = new Array<{ prompt: string; reply: string }>(end - from);
      for (let i = from; i < end; i += 1) {
        const { prompt, reply } = turns[i]!;
        pageTurns[i - from] = { prompt, reply };
      }
      const body: HistoryPageResponse = {
        from,
        total: turns.length,
        turns: pageTurns,
      };
      return jsonResponse(200, body);
    },
  };
}
