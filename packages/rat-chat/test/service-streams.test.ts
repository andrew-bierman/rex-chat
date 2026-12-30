import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { HostEventLog } from "../src/host-event-log";
import type { ChatStateSnapshot } from "../src/server";
import type { TurnEvent } from "../src/owner";
import { startChatService, type ChatService } from "../src/service";
import { serveHostEvents } from "../src/service-sse";
import type { HostSseEvent, SessionSummary } from "../src/service-types";
import { applyStateDelta, type StateDelta } from "../src/state-delta";
import { makeTempStateDir, startMockOwner, waitFor } from "./mock-owner";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const summary = (id: string): SessionSummary => ({
  id,
  name: id,
  acp_session_id: `acp-${id}`,
  status: "Ready",
  blocked: false,
  pending_permissions: 1,
  last_activity_at: "2026-12-30T00:00:00.000Z",
  preview: "",
  active: true,
  location: { endpoint: "http://127.0.0.1:0", host_id: "host" },
});

const permission = (id: string): HostSseEvent => ({
  type: "permission_requested",
  session: summary(id),
  permission: { turn_id: `turn-${id}`, permission_id: 1, title: "Run tests" },
});

interface Frame {
  id?: string;
  event?: string;
  data?: string;
}

/** Reads a stream in the background and collects its frames. */
async function openStream(url: string, headers: Record<string, string> = {}) {
  const res = await fetch(url, { headers });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const frames: Frame[] = [];
  let bytes = 0;
  let ended = false;
  void (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        const frame: Frame = {};
        for (const line of block.split("\n")) {
          const match = /^(id|event|data): (.*)$/.exec(line);
          if (match) frame[match[1] as keyof Frame] = match[2];
        }
        frames.push(frame);
      }
    }
  })()
    .catch(() => {})
    .finally(() => {
      ended = true;
    });
  const close = () => reader.cancel().catch(() => {});
  cleanups.push(close);
  return {
    frames,
    close,
    bytes: () => bytes,
    ended: () => ended,
    lastId: () => frames.findLast((f) => f.id !== undefined)?.id ?? "",
    named: (name: string) => frames.filter((f) => f.event === name),
  };
}

function serveLog(log: HostEventLog, listSessions: () => Promise<SessionSummary[]> = async () => []): string {
  const server = Bun.serve({
    port: 0,
    fetch: (req) => serveHostEvents({ req, log, listSessions, currentToken: () => "t", keepaliveMs: 1_000 }),
  });
  cleanups.push(() => void server.stop(true));
  return server.url.href;
}

const sessionIds = (frames: Frame[]) =>
  frames.map((f) => (JSON.parse(f.data ?? "{}") as HostSseEvent).session.id);

describe("host event log", () => {
  test("knows which positions it can still serve", () => {
    const log = new HostEventLog(2, "e1");
    expect(log.since(0)).toEqual([]);
    expect(log.since(-1)).toBeNull();
    for (const id of ["a", "b", "c"]) log.append(permission(id));
    expect(log.since(0)).toBeNull();
    expect(log.since(1)?.map((e) => e.seq)).toEqual([2, 3]);
    expect(log.since(3)).toEqual([]);
    expect(log.since(4)).toBeNull();
    expect(log.parseId(log.id(3))).toBe(3);
    expect(log.parseId("e2-3")).toBeNull();
    expect(log.parseId("e1-x")).toBeNull();
  });
});

describe("/v1/events delivery", () => {
  test("a burst raised in one tick arrives complete and in order", async () => {
    const log = new HostEventLog();
    const stream = await openStream(serveLog(log));
    await waitFor(() => log.listenerCount === 1);
    const ids = Array.from({ length: 200 }, (_, i) => `s${i}`);
    for (const id of ids) log.append(permission(id));
    await waitFor(() => stream.named("permission_requested").length >= ids.length, 3_000, "every event");
    expect(sessionIds(stream.named("permission_requested"))).toEqual(ids);
  });

  test("a client that lost its connection gets what it missed, once", async () => {
    const log = new HostEventLog();
    const url = serveLog(log);
    // Cut off before any event: the opening frame already carries a position.
    const first = await openStream(url);
    await waitFor(() => first.lastId() !== "");
    await first.close();
    log.append(permission("missed-1"));
    log.append(permission("missed-2"));

    const second = await openStream(url, { "Last-Event-ID": first.lastId() });
    await waitFor(() => second.named("permission_requested").length >= 2);
    log.append(permission("live"));
    await waitFor(() => second.named("permission_requested").length >= 3);
    expect(sessionIds(second.named("permission_requested"))).toEqual(["missed-1", "missed-2", "live"]);
    expect(second.named("resync")).toEqual([]);
  });

  test("a client too far behind, or from an earlier process, gets the full list", async () => {
    const log = new HostEventLog(2);
    const url = serveLog(log, async () => [summary("now")]);
    const stale = log.id(0);
    for (const id of ["a", "b", "c"]) log.append(permission(id));
    for (const id of [stale, "ffffff-1", "garbage"]) {
      const stream = await openStream(url, { "Last-Event-ID": id });
      await waitFor(() => stream.named("resync").length === 1);
      expect(JSON.parse(stream.named("resync")[0].data ?? "")).toEqual({ type: "resync", sessions: [summary("now")] });
      log.append(permission("after"));
      await waitFor(() => stream.named("permission_requested").length === 1);
      expect(sessionIds(stream.named("permission_requested"))).toEqual(["after"]);
      await stream.close();
    }
  });

  test("an event raised while the list is being read is not lost", async () => {
    const log = new HostEventLog();
    const url = serveLog(log, async () => {
      log.append(permission("during"));
      return [];
    });
    const stream = await openStream(url, { "Last-Event-ID": "garbage" });
    await waitFor(() => stream.named("permission_requested").length === 1);
    expect(stream.frames.filter((f) => f.event).map((f) => f.event)).toEqual(["resync", "permission_requested"]);
  });

  test("a list that cannot be read ends the stream so the client retries", async () => {
    const log = new HostEventLog();
    const stream = await openStream(serveLog(log, () => Promise.reject(new Error("no"))), {
      "Last-Event-ID": "garbage",
    });
    await waitFor(() => stream.ended());
    expect(log.listenerCount).toBe(0);
  });
});

describe("/v1/sessions/:id/events?delta=1", () => {
  async function serviceWithOwner(): Promise<{ svc: ChatService; mock: Awaited<ReturnType<typeof startMockOwner>> }> {
    const root = makeTempStateDir("svc-delta");
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const mock = await startMockOwner();
    cleanups.push(() => mock.close());
    fs.mkdirSync(path.join(root, "sessions"));
    fs.symlinkSync(mock.stateDir, path.join(root, "sessions", "one"), "dir");
    for (let i = 0; i < 20; i += 1) mock.addHistory({ prompt: `p${i}`, reply: "x".repeat(5_000) });
    const svc = await startChatService({
      sessionsDir: path.join(root, "sessions"),
      configPath: path.join(root, "service.json"),
      presets: [],
      activePollMs: 5,
      idlePollMs: 5,
    });
    cleanups.push(() => svc.stop(true));
    return { svc, mock };
  }

  function rebuild(frames: Frame[], start: ChatStateSnapshot | null = null): ChatStateSnapshot | null {
    return frames
      .filter((f) => f.event === "delta")
      .reduce((state, f) => applyStateDelta(state, JSON.parse(f.data ?? "") as StateDelta), start);
  }

  test("streams a long chat in a fraction of the bytes, then resumes without repeating it", async () => {
    const { svc, mock } = await serviceWithOwner();
    const auth = { Authorization: `Bearer ${svc.token}` };
    const route = `${svc.url}/v1/sessions/one/events`;
    const full = await openStream(route, auth);
    const delta = await openStream(`${route}?delta=1`, auth);
    await waitFor(() => full.named("state").length > 0 && delta.named("delta").length > 0);

    const events: TurnEvent[] = [];
    for (let i = 1; i <= 15; i += 1) {
      events.push({ kind: "assistant_text", text: `word${i} ` });
      const sofar = events.map((event) => event.text).join("");
      mock.setTurn({
        id: "t1", active: true, stopping: false, stop_reason: null, error: null,
        cursor: i, dropped: false, events: [...events], permissions: [],
      });
      await waitFor(() => rebuild(delta.frames)?.turn?.events[0]?.text === sofar);
      await waitFor(() => full.frames.at(-1)?.data?.includes(`word${i} `));
    }
    const held = rebuild(delta.frames);
    expect(held?.history).toHaveLength(20);
    expect(held).toEqual(JSON.parse(full.named("state").at(-1)?.data ?? "") as ChatStateSnapshot);
    expect(delta.bytes() * 5).toBeLessThan(full.bytes());

    await delta.close();
    const resumed = await openStream(`${route}?delta=1`, { ...auth, "Last-Event-ID": delta.lastId() });
    await waitFor(() => resumed.named("delta").length > 0);
    expect(JSON.parse(resumed.named("delta")[0].data ?? "")).toMatchObject({ history_from: 20, history: [] });
    expect(rebuild(resumed.frames, held)).toEqual(held);
  });

  test("streams without the option still carry the whole state and no ids", async () => {
    const { svc } = await serviceWithOwner();
    const stream = await openStream(`${svc.url}/v1/sessions/one/events`, { Authorization: `Bearer ${svc.token}` });
    await waitFor(() => stream.named("state").length > 0);
    const frame = stream.named("state")[0];
    expect(frame.id).toBeUndefined();
    const state = JSON.parse(frame.data ?? "") as Record<string, unknown>;
    expect(state.history).toHaveLength(20);
    expect("history_from" in state).toBe(false);
  });
});
