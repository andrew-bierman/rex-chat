import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeSnippet, parseSearchQuery, searchSources, searchTurns } from "../src/history-search";
import { JournalStore } from "../src/journal";
import { runSearchCommand } from "../src/search-cli";
import { startChatService, type ChatService } from "../src/service";
import { parseServiceCliArgs } from "../src/service-cli";
import type { HistoryPageResponse, SearchResponse } from "../src/service-types";
import { makeTempStateDir, startMockOwner } from "./mock-owner";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function tempRoot(): string {
  const root = makeTempStateDir("search");
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// The layout Session::create and submit_with write in rust/rat-core/src/lib.rs.
const HEADER = ["rat-proof-1", "host", "rex-session", "pane", "acp-1"].map((f) => `${f}\0`).join("");
const NUL = Buffer.from([0]);

function record(prompt: string, reply: string, rich?: string): Buffer {
  return Buffer.concat([
    Buffer.from(`${prompt}\0${reply}`),
    ...(rich === undefined ? [] : [Buffer.from([0xff]), Buffer.from(rich)]),
    NUL,
  ]);
}

function writeJournal(root: string, id: string, turns: Array<[string, string, string?]>, mtime?: Date): string {
  fs.mkdirSync(path.join(root, id), { recursive: true });
  const file = path.join(root, id, "journal");
  fs.writeFileSync(file, Buffer.concat([Buffer.from(HEADER), ...turns.map((t) => record(...t))]));
  if (mtime) fs.utimesSync(file, mtime, mtime);
  return file;
}

describe("JournalStore", () => {
  test("reads turns, leaves out rich content, and continues as the journal grows", async () => {
    const root = tempRoot();
    const file = writeJournal(root, "a", [["één 🦀", "réponse", '{"prompt":[],"reply":[]}'], ["", ""]]);
    const store = new JournalStore(root);
    const first = await store.read("a");
    expect(first?.turns).toEqual([{ prompt: "één 🦀", reply: "réponse" }, { prompt: "", reply: "" }]);

    // A prompt without a reply is still running; it may yet be taken back.
    const complete = fs.statSync(file).size;
    fs.appendFileSync(file, "withdrawn prompt\0half a rep");
    expect((await store.read("a"))?.turns).toHaveLength(2);
    fs.truncateSync(file, complete);
    fs.appendFileSync(file, record("next", "done"));
    expect((await store.read("a"))?.turns.slice(2)).toEqual([{ prompt: "next", reply: "done" }]);
  });

  test("reads fields that span several read chunks", async () => {
    const root = tempRoot();
    const big = "é".repeat(3 * 1024 * 1024);
    writeJournal(root, "a", [["p1", big, "x".repeat(5 * 1024 * 1024)], ["p2", "after"]]);
    const turns = (await new JournalStore(root).read("a"))?.turns;
    expect(turns?.length).toBe(2);
    expect(turns?.[0].reply === big).toBe(true);
    expect(turns?.[1]).toEqual({ prompt: "p2", reply: "after" });
  });

  test("starts over when the journal is a different file", async () => {
    const root = tempRoot();
    const file = writeJournal(root, "a", [["old", "old"]]);
    const store = new JournalStore(root);
    await store.read("a");
    // Written beside it and renamed, so the inode is certain to differ.
    const other = writeJournal(root, "b", [["new", "new"], ["new2", "new2"]]);
    fs.renameSync(other, file);
    expect((await store.read("a"))?.turns.map((t) => t.prompt)).toEqual(["new", "new2"]);
  });

  test("a missing, foreign or unfinished journal is not an error", async () => {
    const root = tempRoot();
    fs.mkdirSync(path.join(root, "none"));
    fs.mkdirSync(path.join(root, "dir", "journal"), { recursive: true });
    fs.mkdirSync(path.join(root, "foreign"));
    fs.writeFileSync(path.join(root, "foreign", "journal"), "something else\0entirely\0");
    fs.mkdirSync(path.join(root, "starting"));
    fs.writeFileSync(path.join(root, "starting", "journal"), "");
    const store = new JournalStore(root);
    expect(await store.read("none")).toBeNull();
    expect(await store.read("dir")).toBeNull();
    expect(await store.read("foreign")).toBeNull();
    expect((await store.read("starting"))?.turns).toEqual([]);
    fs.writeFileSync(path.join(root, "starting", "journal"), Buffer.concat([Buffer.from(HEADER), record("p", "r")]));
    expect((await store.read("starting"))?.turns).toHaveLength(1);
  });

  test("gives the same answers when nothing fits in memory", async () => {
    const root = tempRoot();
    const file = writeJournal(root, "a", [["one", "1"]]);
    writeJournal(root, "b", [["two", "2"]]);
    const store = new JournalStore(root, 0);
    for (let i = 0; i < 2; i += 1) {
      expect((await store.read("a"))?.turns).toHaveLength(i + 1);
      expect((await store.read("b"))?.turns).toHaveLength(1);
      fs.appendFileSync(file, record("more", "text"));
    }
  });

  test("overlapping reads do not add a turn twice", async () => {
    const root = tempRoot();
    writeJournal(root, "a", [["one", "1"], ["two", "2"]]);
    const store = new JournalStore(root);
    const all = await Promise.all([store.read("a"), store.read("a"), store.read("a")]);
    expect(all.map((h) => h?.turns.length)).toEqual([2, 2, 2]);
  });
});

describe("searching turns", () => {
  const find = async (query: string, turns: Array<[string, string]>) =>
    searchTurns(turns.map(([prompt, reply]) => ({ prompt, reply })), parseSearchQuery(query), 10);

  test.each([
    ["RETRY", "added a retry loop"],
    ["sessions.ts", "edited src/sessions.ts today"],
    ["a+b(c", "the text a+b(c is literal"],
    ['"connection reset"', "got connection\n  reset by peer"],
    ['"still typ', "I am still typing"],
    ["文字", "日本語の文字列です"],
    ["ΣΊΣΥΦΟΣ", "ο Σίσυφος σπρώχνει"],
    ["loop added", "added a retry loop"],
    ["kelvin", "273 Kelvin"],
    ["class", "claſsic long-s"],
  ])("%s matches %s", async (query, reply) => {
    const { matches, hits } = await find(query, [["question", reply]]);
    expect(matches).toBe(1);
    expect(hits[0].field).toBe("reply");
    expect(hits[0].highlights.length).toBeGreaterThan(0);
  });

  test("every term is needed, in the prompt or the reply", async () => {
    const turns: Array<[string, string]> = [["fix the parser", "changed the lexer"], ["fix the parser", "done"]];
    expect((await find("parser lexer", turns)).matches).toBe(1);
    expect((await find('"parser fix"', turns)).matches).toBe(0);
  });

  test("lists the newest turn first and counts what it leaves out", async () => {
    const turns = Array.from({ length: 5 }, (_, i) => ({ prompt: `needle ${i}`, reply: "" }));
    const { matches, hits } = await searchTurns(turns, parseSearchQuery("needle"), 2);
    expect(matches).toBe(5);
    expect(hits.map((h) => h.turn)).toEqual([4, 3]);
    expect(parseSearchQuery("needle")[0].asciiLower).toBe("needle");
    expect(parseSearchQuery("sessions.ts")[0].asciiLower).toBeUndefined();
  });

  test("snippets are one clean line whose highlights point at the match", () => {
    const text = `${"🦀".repeat(50)}\u001b[31m\n\tNeedle\n and   needle${"🦀".repeat(200)}`;
    const terms = parseSearchQuery("needle");
    const at = text.indexOf("Needle");
    const { snippet, highlights } = makeSnippet(text, at, 6, terms);
    expect(snippet.isWellFormed()).toBe(true);
    expect(snippet).not.toMatch(/[\p{Cc}]| {2}/u);
    expect(snippet.startsWith("…") && snippet.endsWith("…")).toBe(true);
    expect(highlights.map(([a, b]) => snippet.slice(a, b))).toEqual(["Needle", "needle"]);
    expect(makeSnippet("abcd", 0, 3, parseSearchQuery("abc bcd")).highlights).toEqual([[0, 4]]);
  });

  test("refuses empty and oversized queries", () => {
    for (const query of ["", "  ", '""', '"', "x".repeat(201), "a b c d e f g h i"]) {
      expect(() => parseSearchQuery(query)).toThrow();
    }
  });

  test("stops at the limit, newest session first, and when the client leaves", async () => {
    const read: string[] = [];
    const sources = [1, 2, 3, 4].map((n) => ({
      id: `s${n}`,
      updatedAtMs: n,
      read: async () => {
        read.push(`s${n}`);
        return [{ prompt: "needle", reply: "" }];
      },
    }));
    const terms = parseSearchQuery("needle");
    const { results, more } = await searchSources(sources, terms, { limit: 2, hits: 1 });
    expect(results.map((r) => r.id)).toEqual(["s4", "s3"]);
    expect(more).toBe(true);
    expect(read).toEqual(["s4", "s3", "s2"]);

    read.length = 0;
    await searchSources(sources, terms, { limit: 2, hits: 1, signal: AbortSignal.abort() });
    expect(read).toEqual([]);
  });
});

describe("rat-service history routes", () => {
  async function start(options: Parameters<typeof startChatService>[0]): Promise<ChatService> {
    const svc = await startChatService({ presets: [], ...options });
    cleanups.push(() => svc.stop(true));
    return svc;
  }
  const get = (svc: ChatService, route: string, token = svc.token) =>
    fetch(`${svc.url}${route}`, { headers: { Authorization: `Bearer ${token}` } });

  test("finds and pages chats whether or not their owner is running", async () => {
    const root = tempRoot();
    const sessions = path.join(root, "sessions");
    fs.mkdirSync(sessions);
    const old = new Date("2026-01-02T03:04:05.000Z");
    // A chat the Rex plugin started has a journal and no meta.json.
    writeJournal(sessions, "block_1", Array.from({ length: 7 }, (_, i) => [`ask ${i}`, `needle ${i}`]), old);
    const mock = await startMockOwner();
    cleanups.push(() => mock.close());
    fs.symlinkSync(mock.stateDir, path.join(sessions, "live"), "dir");
    writeJournal(sessions, "live", [["live needle", "yes"]]);
    const svc = await start({ sessionsDir: sessions, configPath: path.join(root, "service.json") });

    const found = (await (await get(svc, "/v1/search?q=needle")).json()) as SearchResponse;
    expect(found.more).toBe(false);
    expect(found.results.map((r) => [r.session.id, r.session.active, r.matches, r.hits.length])).toEqual([
      ["live", true, 1, 1],
      ["block_1", false, 7, 3],
    ]);
    expect(found.results[1].session.last_activity_at).toBe(old.toISOString());

    const one = (await (await get(svc, "/v1/search?q=needle&session=block_1")).json()) as SearchResponse;
    expect(one.results.map((r) => r.hits.length)).toEqual([7]);
    expect(((await (await get(svc, "/v1/search?q=needle&limit=1")).json()) as SearchResponse).more).toBe(true);

    const page = async (query: string) =>
      (await (await get(svc, `/v1/sessions/block_1/history${query}`)).json()) as HistoryPageResponse;
    const last = await page("?limit=3");
    expect([last.from, last.total, last.turns.map((t) => t.prompt)]).toEqual([4, 7, ["ask 4", "ask 5", "ask 6"]]);
    expect((await page("?limit=3&before=4")).from).toBe(1);
    expect(await page("?before=0")).toEqual({ from: 0, total: 7, turns: [] });
    expect((await page("?before=99")).turns).toHaveLength(7);

    // The answer follows the journal, and a removed chat is gone from it.
    fs.appendFileSync(path.join(sessions, "live", "journal"), record("second", "haystack"));
    expect(((await (await get(svc, "/v1/search?q=haystack")).json()) as SearchResponse).results).toHaveLength(1);
    fs.rmSync(path.join(sessions, "block_1"), { recursive: true });
    expect(((await (await get(svc, "/v1/search?q=needle")).json()) as SearchResponse).results).toHaveLength(1);
    expect((await get(svc, "/v1/sessions/block_1/history")).status).toBe(404);
  });

  test("checks the token and the parameters", async () => {
    const root = tempRoot();
    const svc = await start({ sessionsDir: path.join(root, "none"), configPath: path.join(root, "service.json") });
    expect((await get(svc, "/v1/search?q=x", "wrong")).status).toBe(401);
    expect((await get(svc, "/v1/sessions/x/history", "wrong")).status).toBe(401);
    for (const query of ["", "?q=", "?q=x&limit=0", "?q=x&limit=51", "?q=x&limit=-1", "?q=x&limit=abc"]) {
      expect((await get(svc, `/v1/search${query}`)).status).toBe(400);
    }
    expect((await get(svc, "/v1/sessions/x/history?before=-1")).status).toBe(400);
    expect((await get(svc, "/v1/sessions/x/history?limit=201")).status).toBe(400);
    expect((await get(svc, "/v1/sessions/..%2Fx/history")).status).toBe(400);
    expect(await (await get(svc, "/v1/search?q=x")).json()).toEqual({ query: "x", results: [], more: false });
  });

  test("covers demo sessions", async () => {
    const svc = await start({ demo: true, token: "t", hostId: "h" });
    const found = (await (await get(svc, "/v1/search?q=swift")).json()) as SearchResponse;
    expect(found.results.map((r) => r.session.id)).toEqual(["demo-welcome"]);
    const page = (await (await get(svc, "/v1/sessions/demo-welcome/history")).json()) as HistoryPageResponse;
    expect(page.total).toBe(2);
  });
});

describe("rat-service search", () => {
  test("parses words and options", () => {
    expect(parseServiceCliArgs(["search", "retry", "loop", "--limit", "3", "--json"])).toEqual({
      command: "search",
      query: "retry loop",
      limit: 3,
      sessionsDir: undefined,
      json: true,
    });
    expect(parseServiceCliArgs(["search", "--", "--demo"])).toMatchObject({ query: "--demo" });
    for (const bad of [["search"], ["search", "x", "--limit", "0"], ["search", "x", "--nope"]]) {
      expect(() => parseServiceCliArgs(bad)).toThrow();
    }
  });

  test("prints matching chats without a service", async () => {
    const root = tempRoot();
    writeJournal(root, "a", [["where is the needle", "here"]], new Date("2026-01-02T03:04:05.000Z"));
    fs.writeFileSync(path.join(root, "a", "meta.json"), JSON.stringify({ name: "My\u001b[2J chat", cwd: "/w" }));
    writeJournal(root, "b", [["nothing", "to see"]]);
    const base = { query: "needle", limit: 10, sessionsDir: root };
    expect(await runSearchCommand({ ...base, json: false })).toBe(
      `My [2J chat  (1 match, 2026-01-02 03:04 UTC)\n  ${path.join(root, "a")}\n  #1 prompt: where is the needle`,
    );
    expect(JSON.parse(await runSearchCommand({ ...base, json: true }))).toMatchObject({
      more: false,
      results: [{ id: "a", cwd: "/w", matches: 1 }],
    });
    expect(await runSearchCommand({ ...base, query: "absent", json: false })).toBe("No chats match.");
  });
});
