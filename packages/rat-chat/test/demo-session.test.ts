import { afterEach, describe, expect, test } from "bun:test";
import { createDemoSessions, DEMO_PRESETS, DemoSessionController, type DemoSessionOptions } from "../src/demo-session";
import type { ReplayTurn } from "../src/owner";
import type { ChatStateSnapshot } from "../src/server";
import type { HostSseEvent, SessionLocation } from "../src/service-types";

const HOST: SessionLocation = { endpoint: "http://127.0.0.1:8787", host_id: "host-demo" };
const STEP_MS = 5;

const controllers: DemoSessionController[] = [];

afterEach(() => {
  while (controllers.length > 0) controllers.pop()?.dispose();
});

function makeController(overrides: Partial<DemoSessionOptions> = {}): DemoSessionController {
  const ctrl = new DemoSessionController({
    id: "demo-test",
    name: "Demo Test",
    cwd: "/workspace/test",
    stepMs: STEP_MS,
    hostLocation: HOST,
    ...overrides,
  });
  controllers.push(ctrl);
  return ctrl;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await sleep(2);
  }
}

function asSnapshot(body: unknown): ChatStateSnapshot {
  return body as ChatStateSnapshot;
}

function errorOf(body: unknown): string {
  return (body as { error: string }).error;
}

/** Sends a prompt that triggers the permission card and waits until it is offered. */
async function sendUntilPermission(ctrl: DemoSessionController, text = "please run the tests"): Promise<string> {
  const res = await ctrl.send({ text, revision: ctrl.snapshot().revision });
  expect(res.status).toBe(202);
  await waitFor(() => ctrl.snapshot().offers.length > 0);
  const turnId = ctrl.snapshot().turn?.id;
  if (!turnId) throw new Error("expected an active turn");
  return turnId;
}

describe("DemoSessionController construction, sync & snapshot", () => {
  test("derives defaults and copies the provided history", async () => {
    const history: ReplayTurn[] = [{ prompt: "hi", reply: "hello there" }];
    const ctrl = makeController({ history });
    history.push({ prompt: "mutated", reply: "should not leak" });

    expect(ctrl.id).toBe("demo-test");
    expect(ctrl.name).toBe("Demo Test");
    expect(ctrl.cwd).toBe("/workspace/test");
    expect(ctrl.active).toBe(true);
    await expect(ctrl.sync()).resolves.toBeUndefined();

    const snap = ctrl.snapshot();
    expect(snap).toEqual({
      session: "acp-demo-test",
      capabilities: { image: true, embeddedContext: true },
      status: "Ready",
      blocked: false,
      history: [{ prompt: "hi", reply: "hello there" }],
      pending: null,
      pending_files: 0,
      turn: null,
      offers: [],
      revision: 0,
      submission: null,
    });
  });

  test("honors an explicit acpSessionId", () => {
    const ctrl = makeController({ acpSessionId: "acp-custom" });
    expect(ctrl.snapshot().session).toBe("acp-custom");
    expect(ctrl.summary(HOST).acp_session_id).toBe("acp-custom");
  });
});

describe("DemoSessionController summary", () => {
  test("maps the host location and previews the last history reply", () => {
    const ctrl = makeController({ history: [{ prompt: "q", reply: "  The   final\n answer  " }] });
    const summary = ctrl.summary({ endpoint: "https://host.ts.net", host_id: "h-1", session_id: "ignored" });

    expect(summary.id).toBe("demo-test");
    expect(summary.name).toBe("Demo Test");
    expect(summary.cwd).toBe("/workspace/test");
    expect(summary.acp_session_id).toBe("acp-demo-test");
    expect(summary.status).toBe("Ready");
    expect(summary.blocked).toBe(false);
    expect(summary.pending_permissions).toBe(0);
    expect(summary.preview).toBe("The final answer");
    expect(summary.active).toBe(true);
    expect(Number.isNaN(Date.parse(summary.last_activity_at))).toBe(false);
    expect(summary.location).toEqual({
      endpoint: "https://host.ts.net",
      host_id: "h-1",
      session_id: "demo-rex-session",
      block_id: "demo-block-demo-test",
    });
  });

  test("omits cwd when none is configured and previews nothing without history", () => {
    const ctrl = makeController({ cwd: undefined });
    const summary = ctrl.summary(HOST);
    expect("cwd" in summary).toBe(false);
    expect(summary.preview).toBe("");
  });
});

describe("DemoSessionController send validation", () => {
  test("rejects stale or malformed revisions with 409", async () => {
    const ctrl = makeController();
    for (const revision of [1, -1, 0.5, "0", null]) {
      const res = await ctrl.send({ text: "hello", revision });
      expect(res.status).toBe(409);
      expect(errorOf(res.body)).toMatch(/view changed/);
    }
    expect(ctrl.snapshot().revision).toBe(0);
  });

  test("accepts a send without a revision", async () => {
    const ctrl = makeController();
    const res = await ctrl.send({ text: "hello" });
    expect(res.status).toBe(202);
  });

  test("rejects invalid text and attachments with 400", async () => {
    const ctrl = makeController();
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ text: 42 }, /Invalid message text/],
      [{}, /Invalid message text/],
      [{ text: "bad\0byte" }, /Invalid message text/],
      [{ text: "hi", attachments: "nope" }, /must be an array/],
      [{ text: "hi", attachments: Array.from({ length: 9 }, () => ({})) }, /at most 8/],
      [{ text: "hi", attachments: [null] }, /Invalid attachment item/],
      [{ text: "hi", attachments: ["file"] }, /Invalid attachment item/],
      [{ text: "hi", attachments: [[]] }, /Invalid attachment item/],
      [{ text: "   " }, /Enter a message/],
      [{ text: "", attachments: [] }, /Enter a message/],
    ];
    for (const [payload, message] of cases) {
      const res = await ctrl.send(payload);
      expect(res.status).toBe(400);
      expect(errorOf(res.body)).toMatch(message);
    }
    expect(ctrl.snapshot().turn).toBeNull();
    expect(ctrl.snapshot().revision).toBe(0);
  });

  test("accepts blank text when exactly 8 attachments are provided", async () => {
    const ctrl = makeController();
    const res = await ctrl.send({ text: " ", attachments: Array.from({ length: 8 }, () => ({ name: "a.txt" })) });
    expect(res.status).toBe(202);
  });

  test("rejects a second send while a turn is active", async () => {
    const ctrl = makeController();
    expect((await ctrl.send({ text: "first", revision: 0 })).status).toBe(202);
    const busy = await ctrl.send({ text: "second", revision: 1 });
    expect(busy.status).toBe(409);
    expect(errorOf(busy.body)).toMatch(/busy/);
  });
});

describe("DemoSessionController streaming turn", () => {
  test("streams a reply and completes the turn without a permission prompt", async () => {
    const ctrl = makeController();
    const res = await ctrl.send({ text: "  hello demo  ", revision: 0 });

    expect(res.status).toBe(202);
    const started = asSnapshot(res.body);
    expect(started.status).toBe("Streaming…");
    expect(started.revision).toBe(1);
    expect(started.submission).toBeNull();
    expect(started.turn?.id).toBe("demo-turn-1");
    expect(started.turn?.active).toBe(true);
    expect(started.turn?.events).toEqual([{ kind: "assistant_text", text: "Analyzing request in demo workspace…\n\n" }]);
    expect(started.offers).toEqual([]);

    await waitFor(() => ctrl.snapshot().submission === "complete");
    const done = ctrl.snapshot();
    expect(done.status).toBe("Turn complete");
    expect(done.revision).toBe(3);
    expect(done.turn?.active).toBe(false);
    expect(done.turn?.stop_reason).toBe("end_turn");
    expect(done.turn?.cursor).toBe(2);
    expect(done.history).toHaveLength(1);
    expect(done.history[0]?.prompt).toBe("  hello demo  ");
    expect(done.history[0]?.reply).toContain("Demo response to: `hello demo`");
    expect(done.turn?.events).toEqual([{ kind: "assistant_text", text: done.history[0]?.reply }]);
    expect(ctrl.summary(HOST).preview).toContain("Demo response to: `hello demo`");
  });

  test("allows a new turn after completion and increments the turn id", async () => {
    const ctrl = makeController();
    await ctrl.send({ text: "one", revision: 0 });
    await waitFor(() => ctrl.snapshot().submission === "complete");

    const res = await ctrl.send({ text: "two", revision: ctrl.snapshot().revision });
    expect(res.status).toBe(202);
    expect(asSnapshot(res.body).turn?.id).toBe("demo-turn-2");
    expect(asSnapshot(res.body).submission).toBeNull();

    await waitFor(() => ctrl.snapshot().submission === "complete");
    expect(ctrl.snapshot().history.map((h) => h.prompt)).toEqual(["one", "two"]);
  });
});

describe("DemoSessionController permissions", () => {
  test.each(["permission", "Tool", "RUN", "test", "edit", "approve"])(
    "keyword %p triggers a permission card",
    async (keyword) => {
      const ctrl = makeController();
      await sendUntilPermission(ctrl, `please ${keyword} this`);
      expect(ctrl.snapshot().status).toBe("Waiting for permission");
    },
  );

  test("a keyword embedded in another word does not trigger a permission card", async () => {
    const ctrl = makeController();
    await ctrl.send({ text: "testing runner", revision: 0 });
    await waitFor(() => ctrl.snapshot().submission === "complete");
    expect(ctrl.snapshot().history).toHaveLength(1);
  });

  test("the demo-review session always asks for permission", async () => {
    const ctrl = makeController({ id: "demo-review" });
    await sendUntilPermission(ctrl, "hello");
    expect(ctrl.snapshot().turn?.permissions).toHaveLength(1);
  });

  test("offers allow/always/reject options and reports pending permissions", async () => {
    const ctrl = makeController();
    const turnId = await sendUntilPermission(ctrl);
    const snap = ctrl.snapshot();

    expect(snap.revision).toBe(2);
    expect(snap.offers.map((o) => [o.turn_id, o.permission_id, o.option_id])).toEqual([
      [turnId, 1, "allow_once"],
      [turnId, 1, "allow_always"],
      [turnId, 1, "reject_once"],
    ]);
    expect(snap.offers.every((o) => o.title === "Run tests: bun test")).toBe(true);
    expect(snap.turn?.events.at(-1)).toEqual({
      kind: "tool_call",
      tool_call_id: `tc-${turnId}-1`,
      title: "Run tests: bun test",
      status: "pending",
    });
    expect(ctrl.summary(HOST).pending_permissions).toBe(1);

    // The turn waits for a decision instead of completing on its own.
    await sleep(STEP_MS * 6);
    expect(ctrl.snapshot().revision).toBe(2);
    expect(ctrl.snapshot().turn?.active).toBe(true);
  });

  test.each([
    ["allow_once", "completed", "42 passed, 0 failed"],
    ["allow_always", "completed", "42 passed, 0 failed"],
    ["reject_once", "rejected", "rejected by the user"],
  ])("option %p resolves the tool call as %p", async (optionId, toolStatus, outcome) => {
    const ctrl = makeController();
    const turnId = await sendUntilPermission(ctrl, "run tests");

    const res = await ctrl.permission({
      revision: ctrl.snapshot().revision,
      turn_id: turnId,
      permission_id: 1,
      option_id: optionId,
    });
    expect(res.status).toBe(202);
    const queued = asSnapshot(res.body);
    expect(queued.status).toBe("Permission response queued");
    expect(queued.offers).toEqual([]);
    expect(queued.turn?.permissions).toEqual([]);
    expect(queued.turn?.events[1]).toEqual({
      kind: "tool_call_update",
      tool_call_id: `tc-${turnId}-1`,
      title: "Run tests: bun test",
      status: toolStatus,
    });
    expect(ctrl.summary(HOST).pending_permissions).toBe(0);

    await waitFor(() => ctrl.snapshot().submission === "complete");
    const done = ctrl.snapshot();
    expect(done.status).toBe("Turn complete");
    expect(done.turn?.stop_reason).toBe("end_turn");
    expect(done.history.at(-1)?.prompt).toBe("run tests");
    expect(done.history.at(-1)?.reply).toContain(outcome);
    expect(done.history.at(-1)?.reply).toContain("Demo turn complete.");
  });

  test("rejects stale revisions and malformed payloads", async () => {
    const ctrl = makeController();
    const turnId = await sendUntilPermission(ctrl);
    const revision = ctrl.snapshot().revision;

    for (const badRevision of [undefined, revision - 1, revision + 0.5, String(revision)]) {
      const res = await ctrl.permission({ revision: badRevision, turn_id: turnId, permission_id: 1, option_id: "allow_once" });
      expect(res.status).toBe(409);
      expect(errorOf(res.body)).toMatch(/view changed/);
    }

    const malformed: Record<string, unknown>[] = [
      { turn_id: 7, permission_id: 1, option_id: "allow_once" },
      { turn_id: turnId, permission_id: "1", option_id: "allow_once" },
      { turn_id: turnId, permission_id: 1.5, option_id: "allow_once" },
      { turn_id: turnId, permission_id: 1, option_id: null },
    ];
    for (const payload of malformed) {
      const res = await ctrl.permission({ revision, ...payload });
      expect(res.status).toBe(400);
      expect(errorOf(res.body)).toMatch(/Invalid permission payload/);
    }
    expect(ctrl.snapshot().offers).toHaveLength(3);
  });

  test("rejects unknown turns and options that are not offered", async () => {
    const idle = makeController();
    const noTurn = await idle.permission({ revision: 0, turn_id: "demo-turn-1", permission_id: 1, option_id: "allow_once" });
    expect(noTurn.status).toBe(409);
    expect(errorOf(noTurn.body)).toMatch(/no longer active/);

    const ctrl = makeController();
    const turnId = await sendUntilPermission(ctrl);
    const revision = ctrl.snapshot().revision;

    const wrongTurn = await ctrl.permission({ revision, turn_id: "demo-turn-99", permission_id: 1, option_id: "allow_once" });
    expect(wrongTurn.status).toBe(409);
    expect(errorOf(wrongTurn.body)).toMatch(/no longer active/);

    const wrongPermission = await ctrl.permission({ revision, turn_id: turnId, permission_id: 2, option_id: "allow_once" });
    expect(wrongPermission.status).toBe(409);
    expect(errorOf(wrongPermission.body)).toMatch(/no longer offered/);

    const wrongOption = await ctrl.permission({ revision, turn_id: turnId, permission_id: 1, option_id: "allow_forever" });
    expect(wrongOption.status).toBe(409);
    expect(errorOf(wrongOption.body)).toMatch(/no longer offered/);

    expect(ctrl.snapshot().revision).toBe(revision);
  });

  test("a second decision for the same card is rejected", async () => {
    const ctrl = makeController();
    const turnId = await sendUntilPermission(ctrl);
    const first = await ctrl.permission({
      revision: ctrl.snapshot().revision,
      turn_id: turnId,
      permission_id: 1,
      option_id: "allow_once",
    });
    expect(first.status).toBe(202);

    const second = await ctrl.permission({
      revision: ctrl.snapshot().revision,
      turn_id: turnId,
      permission_id: 1,
      option_id: "reject_once",
    });
    expect(second.status).toBe(409);
    expect(errorOf(second.body)).toMatch(/no longer offered/);
  });
});

describe("DemoSessionController stop", () => {
  test("validates revision, turn_id, and turn activity", async () => {
    const ctrl = makeController();

    const stale = await ctrl.stop({ revision: 3, turn_id: "demo-turn-1" });
    expect(stale.status).toBe(409);
    expect(errorOf(stale.body)).toMatch(/view changed/);

    const missingRevision = await ctrl.stop({ turn_id: "demo-turn-1" });
    expect(missingRevision.status).toBe(409);

    for (const turn_id of ["", 1, undefined]) {
      const res = await ctrl.stop({ revision: 0, turn_id });
      expect(res.status).toBe(400);
      expect(errorOf(res.body)).toMatch(/Invalid turn_id/);
    }

    const idle = await ctrl.stop({ revision: 0, turn_id: "demo-turn-1" });
    expect(idle.status).toBe(409);
    expect(errorOf(idle.body)).toMatch(/no longer active/);

    await ctrl.send({ text: "hello", revision: 0 });
    const wrongTurn = await ctrl.stop({ revision: 1, turn_id: "demo-turn-2" });
    expect(wrongTurn.status).toBe(409);
    expect(errorOf(wrongTurn.body)).toMatch(/no longer active/);
  });

  test("cancels a streaming turn and clears the pending timers", async () => {
    const ctrl = makeController();
    await ctrl.send({ text: "hello", revision: 0 });

    const res = await ctrl.stop({ revision: 1, turn_id: "demo-turn-1" });
    expect(res.status).toBe(202);
    const stopped = asSnapshot(res.body);
    expect(stopped.status).toBe("Stopped");
    expect(stopped.submission).toBe("stopped");
    expect(stopped.revision).toBe(2);
    expect(stopped.turn?.active).toBe(false);
    expect(stopped.turn?.stopping).toBe(false);
    expect(stopped.turn?.stop_reason).toBe("cancelled");
    expect(stopped.turn?.cursor).toBe(1);

    await sleep(STEP_MS * 8);
    const later = ctrl.snapshot();
    expect(later.revision).toBe(2);
    expect(later.status).toBe("Stopped");
    expect(later.history).toEqual([]);

    const again = await ctrl.stop({ revision: 2, turn_id: "demo-turn-1" });
    expect(again.status).toBe(409);

    expect((await ctrl.send({ text: "next", revision: 2 })).status).toBe(202);
  });

  test("cancels a turn waiting for permission and withdraws the offers", async () => {
    const ctrl = makeController();
    const turnId = await sendUntilPermission(ctrl);

    const res = await ctrl.stop({ revision: ctrl.snapshot().revision, turn_id: turnId });
    expect(res.status).toBe(202);
    const stopped = asSnapshot(res.body);
    expect(stopped.turn?.permissions).toEqual([]);
    expect(stopped.offers).toEqual([]);
    expect(ctrl.summary(HOST).pending_permissions).toBe(0);

    const late = await ctrl.permission({
      revision: stopped.revision,
      turn_id: turnId,
      permission_id: 1,
      option_id: "allow_once",
    });
    expect(late.status).toBe(409);
    expect(errorOf(late.body)).toMatch(/no longer active/);
  });

  test("cancels the completion timer scheduled after a permission decision", async () => {
    const ctrl = makeController();
    const turnId = await sendUntilPermission(ctrl);
    await ctrl.permission({ revision: ctrl.snapshot().revision, turn_id: turnId, permission_id: 1, option_id: "allow_once" });

    const res = await ctrl.stop({ revision: ctrl.snapshot().revision, turn_id: turnId });
    expect(res.status).toBe(202);
    await sleep(STEP_MS * 6);
    expect(ctrl.snapshot().submission).toBe("stopped");
    expect(ctrl.snapshot().history).toEqual([]);
  });
});

describe("DemoSessionController listeners, dispose & host events", () => {
  test("subscribe notifies on every state change until unsubscribed", async () => {
    const ctrl = makeController();
    let calls = 0;
    const unsubscribe = ctrl.subscribe(() => {
      calls += 1;
    });

    await ctrl.send({ text: "hello", revision: 0 });
    expect(calls).toBe(1);
    await waitFor(() => ctrl.snapshot().submission === "complete");
    expect(calls).toBe(3);

    unsubscribe();
    await ctrl.send({ text: "again", revision: ctrl.snapshot().revision });
    await waitFor(() => ctrl.snapshot().history.length === 2);
    expect(calls).toBe(3);
  });

  test("rejected requests do not notify listeners", async () => {
    const ctrl = makeController();
    let calls = 0;
    ctrl.subscribe(() => {
      calls += 1;
    });
    await ctrl.send({ text: "" });
    await ctrl.send({ text: "hi", revision: 9 });
    await ctrl.stop({ revision: 0, turn_id: "x" });
    await ctrl.permission({ revision: 0, turn_id: "x", permission_id: 1, option_id: "allow_once" });
    expect(calls).toBe(0);
  });

  test("dispose clears pending timers and listeners", async () => {
    const ctrl = makeController();
    let calls = 0;
    ctrl.subscribe(() => {
      calls += 1;
    });
    await ctrl.send({ text: "hello", revision: 0 });
    expect(calls).toBe(1);

    ctrl.dispose();
    await sleep(STEP_MS * 8);
    expect(calls).toBe(1);
    expect(ctrl.snapshot().status).toBe("Streaming…");
    expect(ctrl.snapshot().revision).toBe(1);
  });

  test("emits deduplicated session_updated events and a permission_requested event", async () => {
    const events: HostSseEvent[] = [];
    const ctrl = makeController({ onHostEvent: (event) => events.push(event) });
    const turnId = await sendUntilPermission(ctrl, "run tests");

    const requested = events.filter((e) => e.type === "permission_requested");
    expect(requested).toHaveLength(1);
    expect(requested[0]?.permission).toEqual({ turn_id: turnId, permission_id: 1, title: "Run tests: bun test" });
    expect(requested[0]?.session.pending_permissions).toBe(1);
    expect(requested[0]?.session.location).toEqual({
      endpoint: HOST.endpoint,
      host_id: HOST.host_id,
      session_id: "demo-rex-session",
      block_id: "demo-block-demo-test",
    });
    // The permission event follows the summary update for the same transition.
    expect(events.at(-2)?.type).toBe("session_updated");
    expect(events.at(-2)?.session.status).toBe("Waiting for permission");

    await ctrl.permission({ revision: ctrl.snapshot().revision, turn_id: turnId, permission_id: 1, option_id: "reject_once" });
    await waitFor(() => ctrl.snapshot().submission === "complete");

    const updates = events.filter((e) => e.type === "session_updated");
    expect(updates.map((e) => e.session.status)).toEqual([
      "Streaming…",
      "Waiting for permission",
      "Permission response queued",
      "Turn complete",
    ]);
    const keys = updates.map(
      (e) => `${e.session.status}|${e.session.blocked}|${e.session.pending_permissions}|${e.session.preview}|${e.session.active}`,
    );
    for (let i = 1; i < keys.length; i += 1) {
      expect(keys[i]).not.toBe(keys[i - 1]);
    }
    expect(updates.every((e) => e.session.id === "demo-test")).toBe(true);
  });

  test("does not emit host events when nothing observable changed", async () => {
    const events: HostSseEvent[] = [];
    const ctrl = makeController({ onHostEvent: (event) => events.push(event) });
    let notifications = 0;
    ctrl.subscribe(() => {
      notifications += 1;
    });

    await ctrl.send({ text: "same", revision: 0 });
    await waitFor(() => ctrl.snapshot().submission === "complete");
    const afterFirst = events.length;

    // A second identical turn re-enters identical summary states, but each still differs from its predecessor.
    await ctrl.send({ text: "same", revision: ctrl.snapshot().revision });
    await waitFor(() => ctrl.snapshot().history.length === 2);

    expect(notifications).toBe(6);
    expect(events.length).toBeLessThanOrEqual(notifications);
    expect(events.length).toBeGreaterThan(afterFirst);
    expect(events.every((e) => e.type === "session_updated")).toBe(true);
  });
});

describe("createDemoSessions & DEMO_PRESETS", () => {
  test("builds the welcome and review sessions wired to the host location", async () => {
    const events: HostSseEvent[] = [];
    const sessions = createDemoSessions(HOST, STEP_MS, (event) => events.push(event));
    controllers.push(...sessions);

    expect(sessions.map((s) => s.id)).toEqual(["demo-welcome", "demo-review"]);
    expect(sessions.map((s) => s.cwd)).toEqual(["/workspace/canal-ai", "/workspace/rex-chat"]);
    expect(sessions.map((s) => s.snapshot().history.length)).toEqual([2, 1]);
    expect(sessions.every((s) => s.snapshot().status === "Ready")).toBe(true);

    const review = sessions[1]!;
    expect(review.summary(HOST).location?.block_id).toBe("demo-block-demo-review");
    await sendUntilPermission(review, "hello");
    expect(events.some((e) => e.type === "permission_requested" && e.session.id === "demo-review")).toBe(true);
  });

  test("defaults stepMs when omitted", () => {
    const sessions = createDemoSessions(HOST);
    controllers.push(...sessions);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.name).toBe("Welcome to Canal AI");
    expect(sessions[1]!.name).toBe("PR Review & Tool Permissions");
  });

  test("exposes two demo presets with unique ids and commands", () => {
    expect(DEMO_PRESETS.map((p) => p.id)).toEqual(["demo-assistant", "demo-reviewer"]);
    for (const preset of DEMO_PRESETS) {
      expect(preset.label.length).toBeGreaterThan(0);
      expect(preset.command.length).toBeGreaterThan(0);
      expect(preset.default_cwd?.startsWith("/workspace/")).toBe(true);
    }
  });
});
