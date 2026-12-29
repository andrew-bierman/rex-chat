import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { OwnerClient } from "../src/owner";
import { OwnerSessionController } from "../src/session-controller";
import { makeTempStateDir, startMockOwner, waitFor, type MockOwnerController } from "./mock-owner";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function setup(options: { cwd?: string } = {}): Promise<{ mock: MockOwnerController; ctrl: OwnerSessionController }> {
  const mock = await startMockOwner();
  cleanups.push(() => mock.close());
  const ctrl = new OwnerSessionController({
    id: "s1",
    name: "Session",
    owner: new OwnerClient(mock.stateDir),
    hostLocation: { endpoint: "http://127.0.0.1:0", host_id: "host" },
    ...options,
  });
  cleanups.push(() => ctrl.dispose());
  await ctrl.init();
  return { mock, ctrl };
}

async function sendAndResolve(
  mock: MockOwnerController,
  ctrl: OwnerSessionController,
  text: string,
  outcome: { result?: { cursor: number }; error?: string },
): Promise<void> {
  const sent = await ctrl.send({ text });
  expect(sent.status).toBe(202);
  await waitFor(() => mock.calls.some((c) => c.op === "submit" && c.text === text), 3_000, "submit to reach owner");
  mock.resolveSubmit(outcome);
  await waitFor(() => ctrl.snapshot().submission !== null, 3_000, "submit outcome");
}

describe("OwnerSessionController submit outcomes", () => {
  const cases: Array<{
    name: string;
    outcome: { result?: { cursor: number }; error?: string };
    submission: string;
    blocked: boolean;
  }> = [
    { name: "a cursor result completes the turn", outcome: { result: { cursor: 1 } }, submission: "complete", blocked: false },
    { name: "a cancelled turn is stopped", outcome: { error: "ACP turn cancelled" }, submission: "stopped", blocked: false },
    { name: "an invalid attachment is rejected", outcome: { error: "Invalid ACP attachment" }, submission: "rejected", blocked: false },
    { name: "a busy owner is rejected", outcome: { error: "Rat owner is busy" }, submission: "rejected", blocked: false },
    { name: "an oversized request is rejected", outcome: { error: "Request exceeds 2 MiB" }, submission: "rejected", blocked: false },
    { name: "an owner at its client limit is rejected", outcome: { error: "Too many Rat clients" }, submission: "rejected", blocked: false },
    { name: "an unknown error is unconfirmed and blocks", outcome: { error: "boom" }, submission: "uncertain", blocked: true },
  ];

  for (const c of cases) {
    test(c.name, async () => {
      const { mock, ctrl } = await setup();
      await sendAndResolve(mock, ctrl, "first", c.outcome);

      const snap = ctrl.snapshot();
      expect(String(snap.submission)).toBe(c.submission);
      expect(snap.blocked).toBe(c.blocked);
      expect(snap.pending).toBeNull();
      expect(snap.pending_files).toBe(0);

      // The double-send guard: only an unconfirmed send may refuse the next one.
      const next = await ctrl.send({ text: "second" });
      expect(next.status).toBe(c.blocked ? 409 : 202);
      if (!c.blocked) mock.resolveSubmit({ result: { cursor: 2 } });
    });
  }

  test("a dropped owner connection mid-submit is unconfirmed and blocks", async () => {
    const mock = await startMockOwner();
    const ctrl = new OwnerSessionController({
      id: "s1",
      name: "Session",
      owner: new OwnerClient(mock.stateDir, { submitTimeoutMs: 150 }),
      hostLocation: { endpoint: "http://127.0.0.1:0", host_id: "host" },
    });
    cleanups.push(() => mock.close());
    await ctrl.init();

    expect((await ctrl.send({ text: "never answered" })).status).toBe(202);
    await waitFor(() => ctrl.snapshot().submission !== null, 3_000, "submit timeout");
    expect(ctrl.snapshot().submission).toBe("uncertain");
    expect(ctrl.snapshot().blocked).toBe(true);
  });
});

describe("OwnerSessionController attachments", () => {
  test("composer attachments reach the owner in the owner's own shapes", async () => {
    const { mock, ctrl } = await setup();
    const file = path.join(mock.stateDir, "notes.md");
    fs.writeFileSync(file, "hello");

    const sent = await ctrl.send({
      text: "look",
      attachments: [
        { type: "reference", path: file },
        { type: "text", name: "log.txt", text: "line" },
        { type: "image", mimeType: "image/png", data: "AAAA" },
      ],
    });
    expect(sent.status).toBe(202);

    // The mock refuses any other shape the way the real owner's decoder does,
    // so the submit is only left pending if the conversion happened.
    const submit = await waitFor(() => mock.calls.find((c) => c.op === "submit"), 3_000, "submit");
    expect(submit.attachments).toEqual([
      { type: "resource_link", uri: `file://${file}`, name: "notes.md", size: 5 },
      { type: "resource", uri: "file:///log.txt", text: "line" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ]);
    expect(ctrl.snapshot().pending_files).toBe(3);

    mock.resolveSubmit({ result: { cursor: 1 } });
    await waitFor(() => ctrl.snapshot().submission === "complete", 3_000, "completion");
    expect(ctrl.snapshot().blocked).toBe(false);
  });

  function makeProject(contents: string): string {
    const dir = makeTempStateDir("proj");
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(path.join(dir, "src", "main.ts"), contents);
    return dir;
  }

  async function submittedAttachments(mock: MockOwnerController, ctrl: OwnerSessionController): Promise<unknown> {
    const sent = await ctrl.send({ text: "look", attachments: [{ type: "reference", path: "src/main.ts" }] });
    expect(sent.status).toBe(202);
    const submit = await waitFor(() => mock.calls.find((c) => c.op === "submit"), 3_000, "submit");
    mock.resolveSubmit({ result: { cursor: 1 } });
    await waitFor(() => ctrl.snapshot().submission === "complete", 3_000, "completion");
    return submit.attachments;
  }

  test("a relative reference resolves against the owner's launch directory", async () => {
    const { mock, ctrl } = await setup();
    const project = makeProject("hello");
    const payload = { text: "look", attachments: [{ type: "reference", path: "src/main.ts" }] };

    // Without a launch record there is nothing to resolve against. That miss is not remembered.
    const refused = await ctrl.send(payload);
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ error: "File reference must be an absolute path: src/main.ts" });

    fs.writeFileSync(path.join(mock.stateDir, "launch.json"), JSON.stringify({ agent: "a", args: [], cwd: project }));
    expect(await submittedAttachments(mock, ctrl)).toEqual([
      { type: "resource_link", uri: `file://${project}/src/main.ts`, name: "main.ts", size: 5 },
    ]);
    // The launch directory is not reported as the session's own cwd.
    expect(ctrl.summary({ endpoint: "", host_id: "" }).cwd).toBeUndefined();
  });

  test("the session's own cwd wins over the launch directory", async () => {
    const project = makeProject("hello");
    const other = makeProject("something else");
    const { mock, ctrl } = await setup({ cwd: project });
    fs.writeFileSync(path.join(mock.stateDir, "launch.json"), JSON.stringify({ agent: "a", args: [], cwd: other }));

    expect(await submittedAttachments(mock, ctrl)).toEqual([
      { type: "resource_link", uri: `file://${project}/src/main.ts`, name: "main.ts", size: 5 },
    ]);
  });

  test("an attachment the bridge cannot convert is a 400 and never reaches the owner", async () => {
    const { mock, ctrl } = await setup();

    const missing = await ctrl.send({ text: "x", attachments: [{ type: "reference", path: "/no/such/file.md" }] });
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual({ error: "File reference not found: /no/such/file.md" });

    const unknown = await ctrl.send({ text: "x", attachments: [{ type: "audio" }] });
    expect(unknown.status).toBe(400);

    expect(mock.calls.some((c) => c.op === "submit")).toBe(false);
    expect(ctrl.snapshot().blocked).toBe(false);
    expect(ctrl.snapshot().pending).toBeNull();
  });
});
