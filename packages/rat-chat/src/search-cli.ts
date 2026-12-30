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

/** One chat's name comes from a file, so keep control characters out of the terminal. */
const oneLine = (text: string) => text.replace(/[\s\p{Cc}]+/gu, " ").trim();

/** Searches the saved chats directly, so it works without a running service. */
export async function runSearchCommand(options: SearchCommandOptions): Promise<string> {
  const terms = parseSearchQuery(options.query);
  const sessionsDir = path.resolve(options.sessionsDir);
  const ids = listStateDirs(sessionsDir);
  if (ids === null) throw new Error(`Cannot read ${sessionsDir}.`);
  const journals = new JournalStore(sessionsDir);
  const sources: SearchSource[] = [];
  for (const id of ids) {
    const updatedAtMs = await journals.updatedAt(id);
    if (updatedAtMs !== null) {
      sources.push({ id, updatedAtMs, read: async () => (await journals.read(id))?.turns ?? [] });
    }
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
