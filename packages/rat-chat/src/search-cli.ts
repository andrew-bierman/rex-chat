import path from "node:path";
import { parseSearchQuery, searchSources, type SearchSource } from "./history-search";
import { JournalStore } from "./journal";
import { listStateDirs, readSessionMeta } from "./service-scanner";

export interface SearchCommandOptions {
  query: string;
  limit: number;
  sessionsDir: string;
  json: boolean;
}

const STAT_CONCURRENCY = 16;
const CONTROL_OR_WS_RE = /[\s\p{Cc}]+/gu;

/** One chat's name comes from a file, so keep control characters out of the terminal. */
function oneLine(text: string): string {
  const len = text.length;
  let cleanAscii = len > 0 && text.charCodeAt(0) > 32 && text.charCodeAt(len - 1) > 32;
  if (cleanAscii) {
    let prevSpace = false;
    for (let i = 0; i < len; i += 1) {
      const code = text.charCodeAt(i);
      if (code < 32 || code >= 127) {
        cleanAscii = false;
        break;
      }
      if (code === 32) {
        if (prevSpace) {
          cleanAscii = false;
          break;
        }
        prevSpace = true;
      } else {
        prevSpace = false;
      }
    }
    if (cleanAscii) return text;
  }
  return text.replace(CONTROL_OR_WS_RE, " ").trim();
}

/** Searches the saved chats directly, so it works without a running service. */
export async function runSearchCommand(options: SearchCommandOptions): Promise<string> {
  const terms = parseSearchQuery(options.query);
  const sessionsDir = path.resolve(options.sessionsDir);
  const ids = listStateDirs(sessionsDir);
  if (ids === null) throw new Error(`Cannot read ${sessionsDir}.`);
  const journals = new JournalStore(sessionsDir);
  const slots = new Array<SearchSource | null>(ids.length).fill(null);
  let nextIndex = 0;
  const workerCount = Math.min(STAT_CONCURRENCY, ids.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < ids.length) {
        const idx = nextIndex++;
        const id = ids[idx]!;
        const updatedAtMs = await journals.updatedAt(id);
        if (updatedAtMs !== null) {
          slots[idx] = { id, updatedAtMs, read: async () => (await journals.read(id))?.turns ?? [] };
        }
      }
    }),
  );
  const sources: SearchSource[] = [];
  for (let i = 0; i < slots.length; i += 1) {
    const src = slots[i];
    if (src !== null) sources.push(src);
  }
  const { results, more } = await searchSources(sources, terms, { limit: options.limit, hits: 3 });
  const chats = results.map(({ id, updatedAtMs, matches, hits }) => {
    const stateDir = path.join(sessionsDir, id);
    const { name, cwd } = readSessionMeta(stateDir);
    return {
      id,
      name: typeof name === "string" ? name : id,
      ...(typeof cwd === "string" ? { cwd } : {}),
      state_dir: stateDir,
      updated_at: new Date(updatedAtMs).toISOString(),
      matches,
      hits,
    };
  });
  if (options.json) return JSON.stringify({ query: options.query, results: chats, more }, null, 2);
  if (chats.length === 0) return "No chats match.";

  const blocks = chats.map((chat) => {
    const count = `${chat.matches} ${chat.matches === 1 ? "match" : "matches"}`;
    const lines = [`${oneLine(chat.name)}  (${count}, ${chat.updated_at.slice(0, 16).replace("T", " ")} UTC)`];
    lines.push(`  ${chat.state_dir}`);
    for (const hit of chat.hits) lines.push(`  #${hit.turn + 1} ${hit.field}: ${hit.snippet}`);
    return lines.join("\n");
  });
  if (more) blocks.push("More chats match. Raise --limit to see them.");
  return blocks.join("\n\n");
}
