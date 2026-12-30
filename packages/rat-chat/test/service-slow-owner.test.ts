import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { startChatService, type ChatService } from "../src/service";
import { OWNER_PROBE_TIMEOUT_MS } from "../src/service-scanner";
import { makeTempStateDir, startMockOwner, waitFor } from "./mock-owner";

const cleanups: Array<() => Promise<void> | void> = [];
// The tests run together, so nothing is taken down until all of them are done.
afterAll(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** Well under one probe timeout, and far above what a list needs. */
const PROMPT_MS = OWNER_PROBE_TIMEOUT_MS / 2;

function sessionsRoot(): string {
  const root = makeTempStateDir("slow");
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function serve(sessionsDir: string): Promise<ChatService> {
  const svc = await startChatService({ sessionsDir, token: "t", hostId: "h", presets: [] });
  cleanups.push(() => svc.stop(true));
  return svc;
}

async function addOwner(root: string, id: string) {
  const mock = await startMockOwner();
  cleanups.push(() => mock.close());
  fs.symlinkSync(mock.stateDir, path.join(root, id), "dir");
  return mock;
}

/**
 * An owner that accepts connections but answers none of them while `held`, as
 * one does until its agent has started. Then it passes them on to a mock owner.
 */
async function addGatedOwner(root: string, id: string, held = true) {
  const mock = await startMockOwner();
  cleanups.push(() => mock.close());
  const dir = path.join(root, id);
  fs.mkdirSync(dir);
  const sockets = new Set<net.Socket>();
  let waiting: net.Socket[] = [];
  let connections = 0;
  const pass = (socket: net.Socket) => {
    const upstream = net.createConnection({ path: mock.socketPath, allowHalfOpen: true });
    upstream.on("error", () => {});
    socket.pipe(upstream).pipe(socket);
  };
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("error", () => {});
    if (held) waiting.push(socket);
    else pass(socket);
  });
  await new Promise<void>((resolve) => server.listen(path.join(dir, "sock"), resolve));
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return {
    connections: () => connections,
    hold: () => {
      held = true;
    },
    release: () => {
      held = false;
      for (const socket of waiting) pass(socket);
      waiting = [];
    },
  };
}

async function timed<T>(work: Promise<T>): Promise<{ value: T; ms: number }> {
  const started = performance.now();
  const value = await work;
  return { value, ms: performance.now() - started };
}

const activeById = (sessions: Array<{ id: string; active: boolean }>) =>
  Object.fromEntries(sessions.map((s) => [s.id, s.active]));

const get = (svc: ChatService, route: string) =>
  fetch(`${svc.url}${route}`, { headers: { Authorization: "Bearer t" } });

describe.concurrent("sessions whose owner is slow to answer", () => {
  test("a starting owner holds up one list, then appears by itself once its agent is ready", async () => {
    const root = sessionsRoot();
    await addOwner(root, "ready");
    const starting = await addGatedOwner(root, "starting");
    const svc = await serve(root);

    for (let i = 0; i < 3; i += 1) {
      const list = await timed(svc.refreshSessions());
      expect(list.ms).toBeLessThan(PROMPT_MS);
      expect(activeById(list.value)).toEqual({ ready: true, starting: false });
    }
    // The lists share one waiting connection instead of queueing more on the owner.
    expect(starting.connections()).toBe(1);

    starting.release();
    await waitFor(async () => activeById(await svc.refreshSessions()).starting, 1_000, "the session to appear");
  }, 10_000);

  test("a known owner that stops answering holds up one list, and recovers", async () => {
    const root = sessionsRoot();
    await addOwner(root, "ready");
    const owner = await addGatedOwner(root, "stalls", false);
    const svc = await serve(root);
    expect(activeById(await svc.refreshSessions())).toEqual({ ready: true, stalls: true });

    owner.hold();
    expect((await timed(svc.refreshSessions())).ms).toBeGreaterThan(PROMPT_MS);
    expect((await timed(svc.refreshSessions())).ms).toBeLessThan(PROMPT_MS);

    owner.release();
    // Once it answers in time again, a list waits for its current state.
    await waitFor(async () => {
      const before = owner.connections();
      await svc.refreshSessions();
      return owner.connections() > before;
    }, 1_000, "the owner to be asked again");
    expect((await get(svc, "/v1/sessions/stalls/state")).status).toBe(200);
  }, 10_000);

  test("opening a chat does not wait for the owners of others", async () => {
    const root = sessionsRoot();
    const svc = await serve(root);
    const other = await addGatedOwner(root, "a-starting");
    await addOwner(root, "b-ready");

    const opened = await timed(get(svc, "/v1/sessions/b-ready/state"));
    expect(opened.value.status).toBe(200);
    const unknown = await timed(get(svc, "/v1/sessions/nope/state"));
    expect(unknown.value.status).toBe(404);
    expect(opened.ms + unknown.ms).toBeLessThan(PROMPT_MS);
    expect(other.connections()).toBe(0);
  }, 10_000);

  test("opening a chat waits for its owner even if a list no longer does", async () => {
    const root = sessionsRoot();
    const starting = await addGatedOwner(root, "starting");
    const svc = await serve(root);

    const opening = get(svc, "/v1/sessions/starting/state");
    setTimeout(() => starting.release(), 200);
    expect((await opening).status).toBe(200);
  }, 10_000);
});
