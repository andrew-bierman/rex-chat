import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { readJournalPane } from "../src/journal";
import { startChatService, type ChatService, type ChatServiceOptions } from "../src/service";
import type { ResumeSessionResponse } from "../src/service-types";
import { makeTempStateDir, waitFor } from "./mock-owner";

const FAKE_OWNER = path.join(import.meta.dir, "fixtures", "fake-owner.mjs");
const PANE = "block:original";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

interface OwnerStart {
  mode: string;
  origin: string | null;
  pid: number;
}

class Host {
  readonly root = makeTempStateDir("resume");
  readonly sessions = path.join(this.root, "s");
  readonly ownerBin = path.join(this.root, "owner");

  constructor() {
    fs.mkdirSync(this.sessions);
    fs.writeFileSync(this.ownerBin, `#!/bin/sh\nexec '${process.execPath}' '${FAKE_OWNER}' "$@"\n`, { mode: 0o755 });
    cleanups.push(() => {
      for (const id of fs.readdirSync(this.sessions)) this.killOwner(id);
      fs.rmSync(this.root, { recursive: true, force: true });
    });
  }

  dir(id: string): string {
    return path.join(this.sessions, id);
  }

  /** A session as its owner left it, with `meta.json` only when the service made it. */
  save(id: string, options: { meta?: boolean } = {}): void {
    fs.mkdirSync(this.dir(id));
    fs.writeFileSync(path.join(this.dir(id), "launch.json"), "{}");
    const fields = ["rat-proof-1", "host", "session:1", PANE, "acp-1", "before", "the crash"];
    fs.writeFileSync(path.join(this.dir(id), "journal"), fields.map((f) => `${f}\0`).join(""));
    if (options.meta !== false) fs.writeFileSync(path.join(this.dir(id), "meta.json"), JSON.stringify({ name: "Saved" }));
  }

  starts(id: string): OwnerStart[] {
    const file = path.join(this.dir(id), "starts");
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as OwnerStart);
  }

  /** Ends the owner the way a crash does: the socket file stays behind. */
  killOwner(id: string): void {
    const held = path.join(this.dir(id), "held");
    if (!fs.existsSync(held)) return;
    try {
      process.kill(Number(fs.readFileSync(held, "utf8")), "SIGKILL");
    } catch {
      // already gone
    }
    fs.rmSync(held);
  }

  async service(options: ChatServiceOptions = {}): Promise<ChatService> {
    const svc = await startChatService({
      token: "t",
      hostId: "h",
      sessionsDir: this.sessions,
      ownerBin: this.ownerBin,
      presets: [],
      idlePollMs: 20,
      ...options,
    });
    cleanups.push(() => svc.stop());
    return svc;
  }
}

async function resume(svc: ChatService, id: string, token = "t") {
  const res = await fetch(`${svc.url}/v1/sessions/${id}/resume`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  return { status: res.status, body: (await res.json()) as ResumeSessionResponse & { error?: string } };
}

describe("POST /v1/sessions/:id/resume", () => {
  test("starts the owner of a saved session with its original block", async () => {
    const host = new Host();
    host.save("a");
    const svc = await host.service();
    expect((await svc.refreshSessions())[0].active).toBe(false);

    const { status, body } = await resume(svc, "a");
    expect(status).toBe(200);
    expect(body.session).toMatchObject({ id: "a", name: "Saved", active: true, status: "Ready" });
    expect(body.state.history).toEqual([{ prompt: "before", reply: "the crash" }]);
    expect(host.starts("a")).toMatchObject([{ mode: "resume", origin: PANE }]);
    expect((await svc.refreshSessions())[0].active).toBe(true);
  });

  test("concurrent requests share one owner, and a running one is left alone", async () => {
    const host = new Host();
    host.save("a");
    const svc = await host.service();
    const all = await Promise.all([resume(svc, "a"), resume(svc, "a"), resume(svc, "a")]);
    expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
    expect((await resume(svc, "a")).status).toBe(200);
    expect(host.starts("a")).toHaveLength(1);
  });

  test("an open stream recovers after its owner crashed", async () => {
    const host = new Host();
    host.save("a");
    const svc = await host.service();
    await resume(svc, "a");
    const stream = await fetch(`${svc.url}/v1/sessions/a/events`, { headers: { authorization: "Bearer t" } });
    let last = "";
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of stream.body!) last = decoder.decode(chunk);
    })().catch(() => {});

    host.killOwner("a");
    await waitFor(() => last.includes("Owner disconnected"), 3_000, "disconnect");
    const { status, body } = await resume(svc, "a");
    expect([status, body.state.status, body.state.history.length]).toEqual([200, "Ready", 1]);
    await waitFor(() => last.includes('"status":"Ready"'), 3_000, "recovery");
  });

  test("uses the owner another program started at the same moment", async () => {
    const host = new Host();
    host.save("a");
    const svc = await host.service();
    fs.writeFileSync(path.join(host.dir("a"), "rival"), "");
    const { status, body } = await resume(svc, "a");
    expect([status, body.session?.active]).toEqual([200, true]);
    // Ours, which was refused, and the one that won.
    expect(host.starts("a")).toHaveLength(2);
  });

  test("finds a chat started from the Rex plugin, which has no meta.json", async () => {
    const host = new Host();
    host.save("block_1", { meta: false });
    const svc = await host.service();
    expect(await svc.refreshSessions()).toEqual([]);
    expect((await resume(svc, "block_1")).body.session.active).toBe(true);
  });

  test("reports the owner's reason and keeps the session", async () => {
    const host = new Host();
    host.save("a");
    fs.writeFileSync(path.join(host.dir("a"), "refuse"), "");
    const svc = await host.service();
    const { status, body } = await resume(svc, "a");
    expect(status).toBe(503);
    expect(body.error).toContain("Previous prompt outcome is unknown");
    expect(fs.existsSync(path.join(host.dir("a"), "journal"))).toBe(true);

    fs.rmSync(path.join(host.dir("a"), "refuse"));
    expect((await resume(svc, "a")).status).toBe(200);
  });

  test("refuses unknown and unsaved sessions and a bad token", async () => {
    const host = new Host();
    host.save("a");
    fs.mkdirSync(host.dir("empty"));
    const svc = await host.service();
    expect((await resume(svc, "nope")).status).toBe(404);
    expect((await resume(svc, "..%2Fs%2Fa")).status).toBe(400);
    expect((await resume(svc, "empty")).status).toBe(409);
    expect((await resume(svc, "a", "wrong")).status).toBe(401);
    expect(host.starts("a")).toEqual([]);
  });

  test("demo sessions are always running", async () => {
    const svc = await startChatService({ demo: true, token: "t", hostId: "h" });
    cleanups.push(() => svc.stop());
    const [first] = await svc.refreshSessions();
    expect((await resume(svc, first.id)).body.session.id).toBe(first.id);
    expect((await resume(svc, "nope")).status).toBe(404);
  });
});

describe("readJournalPane", () => {
  test("reads the block only from a complete Rat journal header", () => {
    const host = new Host();
    host.save("a");
    expect(readJournalPane(host.dir("a"))).toBe(PANE);
    for (const content of ["", "other\0h\0s\0block:x\0acp\0", "rat-proof-1\0h\0s\0block:x", "rat-proof-1\0h\0s\0pane\0acp\0"]) {
      fs.writeFileSync(path.join(host.dir("a"), "journal"), content);
      expect(readJournalPane(host.dir("a"))).toBeNull();
    }
    expect(readJournalPane(host.dir("missing"))).toBeNull();
  });
});
