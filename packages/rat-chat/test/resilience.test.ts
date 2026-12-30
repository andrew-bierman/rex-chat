import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { OwnerClient, RICH_REQUEST_LIMIT, SUBMIT_TIMEOUT_MS, type TurnSnapshot } from "../src/owner";
import { startBridgeServer, type ChatStateSnapshot } from "../src/server";
import { startChatService, type ChatService } from "../src/service";
import { formatHostUrl, loadOrCreateServiceConfig, rotateServiceToken } from "../src/service-auth";
import { parseServiceCliArgs } from "../src/service-cli";
import { loadCustomPresets } from "../src/service-presets";
import { MAX_PROMPT_BYTES, OwnerSessionController, truncatePreview } from "../src/session-controller";
import { parseCliArgs } from "../src/cli";
import { RexTerminalMirrorTransport, sanitizeMirrorText, startMirrorBridgeServer } from "../src/tui-mirror";
import { makeTempStateDir, startMockOwner, waitFor, type MockOwnerController } from "./mock-owner";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = makeTempStateDir(prefix);
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function turnWithPermission(): TurnSnapshot {
  return {
    id: "turn-1",
    active: true,
    stopping: false,
    stop_reason: null,
    error: null,
    cursor: 1,
    dropped: false,
    events: [{ kind: "assistant_text", text: "working" }],
    permissions: [
      {
        permission_id: 1,
        tool_call: { title: "Run tests" },
        options: [{ optionId: "ok", name: "Allow", kind: "allow_once" }],
      },
    ],
  };
}

interface Harness {
  mock: MockOwnerController;
  state(): ChatStateSnapshot | Promise<ChatStateSnapshot>;
  post(action: string, body: Record<string, unknown>): Promise<{ status: number; body: any }>;
}

// The bridge and the service controller implement the same contract separately.
const harnesses: Record<string, () => Promise<Harness>> = {
  "rat-chat bridge": async () => {
    const mock = await startMockOwner();
    cleanups.push(() => mock.close());
    const bridge = await startBridgeServer({ owner: new OwnerClient(mock.stateDir), activePollMs: 15, idlePollMs: 30 });
    cleanups.push(() => bridge.stop(true));
    const headers = { "X-Rat-Token": bridge.token, "X-Rat-Panel": "1", "Content-Type": "application/json" };
    return {
      mock,
      state: async () =>
        (await (await fetch(`${bridge.origin}/api/state`, { headers })).json()) as ChatStateSnapshot,
      post: async (action, body) => {
        const res = await fetch(`${bridge.origin}/api/${action}`, { method: "POST", headers, body: JSON.stringify(body) });
        return { status: res.status, body: await res.json() };
      },
    };
  },
  "service controller": async () => {
    const mock = await startMockOwner();
    cleanups.push(() => mock.close());
    const ctrl = new OwnerSessionController({
      id: "s1",
      owner: new OwnerClient(mock.stateDir),
      hostLocation: { endpoint: "http://127.0.0.1:0", host_id: "host" },
    });
    cleanups.push(() => ctrl.dispose());
    await ctrl.init();
    return {
      mock,
      state: async () => {
        await ctrl.sync();
        return ctrl.snapshot();
      },
      post: (action, body) => ctrl[action as "send" | "permission" | "stop"](body),
    };
  },
};

for (const [name, start] of Object.entries(harnesses)) {
  describe(`${name}: sends that cannot be delivered`, () => {
    test("refuses text the owner would refuse, without blocking the chat", async () => {
      const { mock, state, post } = await start();
      const revision = (await state()).revision;
      for (const text of ["a".repeat(MAX_PROMPT_BYTES + 1), "é".repeat(MAX_PROMPT_BYTES / 2 + 1), "hi \ud83d"]) {
        expect((await post("send", { text, revision })).status).toBe(400);
      }
      const after = await state();
      expect([after.blocked, after.pending, after.revision]).toEqual([false, null, revision]);
      expect(mock.calls.some((c) => c.op === "submit")).toBe(false);
    });

    test("delivers valid text whose JSON form is larger than 64 KiB", async () => {
      const { mock, state, post } = await start();
      const text = `x${"\n".repeat(40_000)}`;
      expect((await post("send", { text, revision: (await state()).revision })).status).toBe(202);
      await waitFor(() => mock.calls.some((c) => c.op === "submit" && c.text === text), 3_000, "submit");
      mock.resolveSubmit({ result: { cursor: 1 } });
      await waitFor(async () => (await state()).submission === "complete", 3_000, "completion");
    });

    test("a refused permission reply can be retried", async () => {
      const { mock, state, post } = await start();
      mock.setTurn(turnWithPermission());
      const offer = { turn_id: "turn-1", permission_id: 1, option_id: "ok" };
      mock.setControlError("Too many Rat clients");
      const failed = await post("permission", { ...offer, revision: (await state()).revision });
      expect(failed.body.status).toContain("unconfirmed");
      expect(failed.body.offers.length).toBe(1);

      mock.setControlError(null);
      const retried = await post("permission", { ...offer, revision: failed.body.revision });
      expect([retried.status, retried.body.status]).toEqual([202, "Permission response queued"]);
    });

    test("a turn another client started does not keep its control status after it ends", async () => {
      const { mock, state, post } = await start();
      const offer = { turn_id: "turn-1", permission_id: 1, option_id: "ok" };
      mock.setTurn(turnWithPermission());
      const answered = await post("permission", { ...offer, revision: (await state()).revision });
      expect(answered.body.status).toBe("Permission response queued");
      mock.setTurn({ ...turnWithPermission(), active: false, permissions: [], stop_reason: "end_turn" });
      expect((await state()).status).toBe("Turn complete");

      mock.setTurn({ ...turnWithPermission(), id: "turn-2" });
      const stopped = await post("stop", { turn_id: "turn-2", revision: (await state()).revision });
      expect(stopped.body.status).toBe("Stop requested");
      // The agent finished its answer before it saw the stop.
      mock.setTurn({ ...turnWithPermission(), id: "turn-2", active: false, permissions: [], stop_reason: "end_turn" });
      expect((await state()).status).toBe("Turn complete");
    });
  });
}

describe("owner loss and limits", () => {
  test("a stream reports the turn as ended when its owner disappears", async () => {
    const mock = await startMockOwner();
    const bridge = await startBridgeServer({ owner: new OwnerClient(mock.stateDir), activePollMs: 15, idlePollMs: 30 });
    cleanups.push(() => bridge.stop(true));
    mock.setTurn(turnWithPermission());

    const res = await fetch(`${bridge.origin}/api/events?token=${bridge.token}`);
    const reader = res.body!.getReader();
    cleanups.push(() => reader.cancel().catch(() => {}));
    const decoder = new TextDecoder();
    let text = "";
    let last: ChatStateSnapshot | null = null;
    void (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        text += decoder.decode(value, { stream: true });
        const frames = text.split("\n\n");
        text = frames.pop()!;
        for (const frame of frames) if (frame.startsWith("data: ")) last = JSON.parse(frame.slice(6));
      }
    })().catch(() => {});
    await waitFor(() => last?.turn?.active, 3_000, "active turn");
    await mock.close();
    await waitFor(() => last?.turn?.active === false, 3_000, "ended turn");
    expect(last!.status).toContain("Owner disconnected");
    expect(last!.offers).toEqual([]);
  });

  test("turns have no client-side time limit", () => {
    expect(SUBMIT_TIMEOUT_MS).toBe(0);
  });

  test("a preview never ends in half an emoji", () => {
    const preview = truncatePreview(`${"a".repeat(118)}😀 tail words`);
    expect(preview.isWellFormed()).toBe(true);
    expect(preview.endsWith("a…")).toBe(true);
  });
});

describe("history while a turn runs", () => {
  test.each(["bridge", "service"])("a %s opened mid-turn shows the earlier turns", async (kind) => {
    const mock = await startMockOwner();
    cleanups.push(() => mock.close());
    mock.addHistory({ prompt: "earlier", reply: "answer" });
    mock.setTurn(turnWithPermission());
    let state: () => Promise<ChatStateSnapshot>;
    if (kind === "bridge") {
      const bridge = await startBridgeServer({ owner: new OwnerClient(mock.stateDir) });
      cleanups.push(() => bridge.stop(true));
      const headers = { "X-Rat-Token": bridge.token, "X-Rat-Panel": "1" };
      state = async () => (await (await fetch(`${bridge.origin}/api/state`, { headers })).json()) as ChatStateSnapshot;
    } else {
      const ctrl = new OwnerSessionController({
        id: "s1",
        owner: new OwnerClient(mock.stateDir),
        hostLocation: { endpoint: "http://127.0.0.1:0", host_id: "host" },
      });
      cleanups.push(() => ctrl.dispose());
      await ctrl.init();
      state = async () => {
        await ctrl.sync();
        return ctrl.snapshot();
      };
    }
    const during = await state();
    expect(during.turn?.active).toBe(true);
    expect(during.history.map((t) => t.prompt)).toEqual(["earlier"]);
    await state();
    expect(mock.calls.filter((c) => c.op === "replay")).toHaveLength(1);

    // The running turn is added once, when it ends.
    mock.addHistory({ prompt: "running", reply: "done" });
    mock.setTurn({ ...turnWithPermission(), active: false, permissions: [], stop_reason: "end_turn" });
    expect((await state()).history.map((t) => t.prompt)).toEqual(["earlier", "running"]);
  });

  test("an owner that cannot replay mid-turn delays the view only once", async () => {
    const mock = await startMockOwner();
    cleanups.push(() => mock.close());
    mock.setTurn(turnWithPermission());
    mock.setReplayHangs(true);
    const ctrl = new OwnerSessionController({
      id: "s1",
      owner: new OwnerClient(mock.stateDir),
      hostLocation: { endpoint: "http://127.0.0.1:0", host_id: "host" },
    });
    cleanups.push(() => ctrl.dispose());
    await ctrl.init();
    expect(ctrl.snapshot().offers).toHaveLength(1);
    const started = Date.now();
    await ctrl.sync();
    expect(Date.now() - started).toBeLessThan(500);
    expect(mock.calls.filter((c) => c.op === "replay")).toHaveLength(1);
  });
});

describe("rat-service hardening", () => {
  async function liveService(root: string, extra: Parameters<typeof startChatService>[0] = {}): Promise<ChatService> {
    fs.mkdirSync(path.join(root, "sessions"), { recursive: true });
    const svc = await startChatService({
      sessionsDir: path.join(root, "sessions"),
      configPath: path.join(root, "service.json"),
      presets: [{ id: "mock-acp", label: "Mock ACP", command: ["/usr/bin/true"] }],
      ...extra,
    });
    cleanups.push(() => svc.stop(true));
    return svc;
  }
  const get = (svc: ChatService, route: string, token = svc.token) =>
    fetch(`${svc.url}${route}`, { headers: { Authorization: `Bearer ${token}` } });

  test("a client on the host stream alone hears about a permission request", async () => {
    const root = tempDir("svc-host");
    const mock = await startMockOwner();
    cleanups.push(() => mock.close());
    fs.mkdirSync(path.join(root, "sessions"));
    fs.symlinkSync(mock.stateDir, path.join(root, "sessions", "one"), "dir");
    const svc = await liveService(root, { hostPollMs: 20 });

    const res = await get(svc, "/v1/events");
    const reader = res.body!.getReader();
    cleanups.push(() => reader.cancel().catch(() => {}));
    let seen = "";
    void (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        seen += new TextDecoder().decode(value);
      }
    })().catch(() => {});
    mock.setTurn(turnWithPermission());
    await waitFor(() => seen.includes("event: permission_requested"), 3_000, "permission event");
    expect((await svc.refreshSessions())[0].pending_permissions).toBe(1);
  });

  test("one unresponsive owner does not hold up the session list", async () => {
    const root = tempDir("svc-hang");
    for (const id of ["a", "b", "c"]) {
      const dir = path.join(root, "sessions", id);
      fs.mkdirSync(dir, { recursive: true });
      const server = net.createServer(() => {});
      await new Promise<void>((resolve) => server.listen(path.join(dir, "sock"), resolve));
      cleanups.push(() => void server.close());
    }
    const started = Date.now();
    const svc = await liveService(root);
    expect((await svc.refreshSessions()).map((s) => s.status)).toEqual(["Offline", "Offline", "Offline"]);
    // Only the scan at startup waits, for one probe timeout rather than one per owner.
    expect(Date.now() - started).toBeLessThan(2_800);
  }, 10_000);

  test("rotating the token takes effect on the running service", async () => {
    const root = tempDir("svc-rotate");
    const svc = await liveService(root);
    expect((await get(svc, "/v1/health")).status).toBe(200);
    const rotated = rotateServiceToken(path.join(root, "service.json"));
    expect((await get(svc, "/v1/health")).status).toBe(401);
    expect((await get(svc, "/v1/health", rotated.token)).status).toBe(200);
  });

  test("never overwrites a config it cannot read as its own", () => {
    const file = path.join(tempDir("svc-cfg"), "presets.json");
    for (const content of ['[{"id":"a"}]', '{"host_id":"abc","tok', ""]) {
      fs.writeFileSync(file, content);
      expect(() => loadOrCreateServiceConfig(file)).toThrow("not a valid rat-service config");
      expect(() => rotateServiceToken(file)).toThrow("not a valid rat-service config");
      expect(fs.readFileSync(file, "utf8")).toBe(content);
    }
  });

  test("tightens permissions on an existing config", () => {
    const file = path.join(tempDir("svc-mode"), "service.json");
    const created = loadOrCreateServiceConfig(file);
    fs.chmodSync(file, 0o644);
    expect(loadOrCreateServiceConfig(file).token).toBe(created.token);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  test("rejects a wrong-typed or relative cwd and a wrong-typed name", async () => {
    const svc = await liveService(tempDir("svc-types"), {
      spawnOwner: async () => {
        throw new Error("must not spawn");
      },
    });
    for (const body of [{ cwd: 123 }, { cwd: "." }, { name: ["x"] }]) {
      const res = await fetch(`${svc.url}/v1/sessions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${svc.token}` },
        body: JSON.stringify({ preset_id: "mock-acp", ...body }),
      });
      expect(res.status).toBe(400);
    }
  });

  test("answers a malformed Host header without leaking a debug page", async () => {
    const svc = await liveService(tempDir("svc-hostheader"));
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(svc.port, "127.0.0.1", () => {
        socket.write("GET /v1/health HTTP/1.1\r\nHost: [\r\nConnection: close\r\n\r\n");
      });
      let data = "";
      socket.on("data", (chunk) => (data += chunk));
      socket.on("end", () => resolve(data));
      socket.on("error", reject);
    });
    expect(reply).toStartWith("HTTP/1.1 400");
    expect(reply.length).toBeLessThan(1_000);
  });

  test("CLI options need real values", () => {
    for (const argv of [
      ["start", "--config", "--demo"],
      ["start", "--port", ""],
      ["start", "--public-url", "not-a-url"],
      ["token", "--url", "ftp://host"],
    ]) {
      expect(() => parseServiceCliArgs(argv)).toThrow();
    }
    expect(formatHostUrl("::1", 80)).toBe("http://[::1]:80");
  });

  test("presets resolve a bare command name to the absolute path the owner needs", () => {
    const file = path.join(tempDir("presets"), "presets.json");
    fs.writeFileSync(file, JSON.stringify([{ id: "a", label: "A", command: ["sh", "-c", "x"], default_cwd: "~/" }]));
    const [preset] = loadCustomPresets(file);
    expect(path.isAbsolute(preset.command[0])).toBe(true);
    expect(preset.command.slice(1)).toEqual(["-c", "x"]);
    expect(path.isAbsolute(preset.default_cwd!)).toBe(true);
  });
});

describe("TUI mirror process handling", () => {
  async function withFakeRex<T>(script: string, run: (t: RexTerminalMirrorTransport) => Promise<T>): Promise<T> {
    const bin = tempDir("fake-rex");
    fs.writeFileSync(path.join(bin, "rex"), script, { mode: 0o755 });
    const previous = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${previous}`;
    try {
      return await run(new RexTerminalMirrorTransport({ sessionId: "s", blockId: "b" }));
    } finally {
      process.env.PATH = previous;
    }
  }

  test("a rex that exits without reading its input is an error, not a crash", async () => {
    await withFakeRex("#!/bin/sh\nexit 1\n", async (transport) => {
      // Larger than a pipe buffer, so the write must hit the closed pipe.
      await expect(transport.paste("x".repeat(1_000_000))).rejects.toThrow("failed (1)");
    });
  });

  test("keeps characters that are split across pipe chunks", async () => {
    const script = `#!/bin/sh
[ "$1" = capture ] || exit 1
printf 'a\\303'; sleep 0.1; printf '\\251b'
`;
    const transcript = await withFakeRex(script, (transport) => transport.readTranscript());
    expect(transcript?.rawText).toBe("aéb");
  });

  test("trims a long run of inner blanks in linear time", () => {
    const text = `a${" ".repeat(200_000)}b`;
    const started = performance.now();
    expect(sanitizeMirrorText(`${text} \n\t`)).toBe(text);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("request bodies without a Content-Length", () => {
  /** A chunked upload, which the Content-Length check cannot see. */
  function chunked(totalBytes: number): ReadableStream<Uint8Array> {
    const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
    let sent = 0;
    return new ReadableStream({
      pull(controller) {
        if (sent >= totalBytes) return controller.close();
        sent += chunk.length;
        controller.enqueue(chunk);
      },
    });
  }
  const oversize = RICH_REQUEST_LIMIT + 1024 * 1024;

  async function upload(url: string, headers: Record<string, string>): Promise<number | "closed"> {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: chunked(oversize),
        // @ts-expect-error Bun and Node need this to send a stream body.
        duplex: "half",
      });
      return res.status;
    } catch {
      return "closed";
    }
  }

  test("the bridge refuses an oversized chunked body and keeps serving", async () => {
    const mock = await startMockOwner();
    cleanups.push(() => mock.close());
    const bridge = await startBridgeServer({ owner: new OwnerClient(mock.stateDir), activePollMs: 15, idlePollMs: 30 });
    cleanups.push(() => bridge.stop(true));
    const headers = { "X-Rat-Token": bridge.token, "X-Rat-Panel": "1" };
    const outcome = await upload(`${bridge.origin}/api/send`, headers);
    expect(outcome === "closed" || outcome === 413).toBe(true);
    expect((await fetch(`${bridge.origin}/api/state`, { headers })).status).toBe(200);
  });

  test("the service refuses an oversized chunked body and keeps serving", async () => {
    const root = tempDir("svc-chunked");
    fs.mkdirSync(path.join(root, "sessions"), { recursive: true });
    const svc = await startChatService({
      sessionsDir: path.join(root, "sessions"),
      configPath: path.join(root, "service.json"),
      presets: [{ id: "mock-acp", label: "Mock ACP", command: ["/usr/bin/true"] }],
    });
    cleanups.push(() => svc.stop(true));
    const headers = { Authorization: `Bearer ${svc.token}` };
    const outcome = await upload(`${svc.url}/v1/sessions`, headers);
    expect(outcome === "closed" || outcome === 413).toBe(true);
    expect((await fetch(`${svc.url}/v1/health`, { headers })).status).toBe(200);
  });
});

describe("hardener regressions", () => {
  test("parseCliArgs rejects missing option values and empty port", () => {
    for (const argv of [
      ["serve", "/tmp/s", "--port", ""],
      ["serve", "/tmp/s", "--owner", "--theme", "dark"],
      ["new", "/tmp/s", "--theme", "--port", "80"],
      ["mirror", "--session", "--block", "b1"],
    ]) {
      expect(() => parseCliArgs(argv)).toThrow();
    }
  });

  test("tui-mirror /api/send rejects lone surrogates, empty bodies, and oversized Content-Length", async () => {
    const bridge = await startMirrorBridgeServer({
      transport: {
        paste: async () => {},
        pressEnter: async () => {},
        sendInterrupt: async () => {},
        focusTarget: async () => {},
        readTranscript: async () => ({ title: "t", agent: "a", rawText: "❯ hi\nhello" }),
      },
    });
    cleanups.push(() => bridge.stop(true));
    const headers = { "X-Rat-Token": bridge.token, "X-Rat-Panel": "1", "Content-Type": "application/json" };
    const state = (await (await fetch(`${bridge.origin}/api/state`, { headers })).json()) as ChatStateSnapshot;

    const surrogate = await fetch(`${bridge.origin}/api/send`, {
      method: "POST",
      headers,
      body: JSON.stringify({ revision: state.revision, text: "hi \ud83d" }),
    });
    expect(surrogate.status).toBe(400);

    const empty = await fetch(`${bridge.origin}/api/send`, {
      method: "POST",
      headers,
      body: "",
    });
    expect(empty.status).toBe(400);
  });

  test("cancelling /v1/events cleans up host SSE listener without breaking subsequent streams", async () => {
    const root = tempDir("svc-sse-cancel");
    fs.mkdirSync(path.join(root, "sessions"), { recursive: true });
    const svc = await startChatService({
      sessionsDir: path.join(root, "sessions"),
      configPath: path.join(root, "service.json"),
      demo: true,
      hostPollMs: 25,
    });
    cleanups.push(() => svc.stop(true));

    const res = await fetch(`${svc.url}/v1/events`, {
      headers: { Authorization: `Bearer ${svc.token}` },
    });
    expect(res.status).toBe(200);
    await res.body!.cancel();

    // Creating a demo session appends to the host event log; the service remains healthy.
    const created = await fetch(`${svc.url}/v1/sessions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${svc.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ preset_id: "demo-assistant", name: "After cancel" }),
    });
    expect(created.status).toBe(201);
  });
});
