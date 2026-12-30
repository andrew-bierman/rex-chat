import { afterEach, describe, expect, test } from "bun:test";
import { LiveTurnReader, MAX_ADDED_EVENTS } from "../src/live-turn";
import { OwnerClient, OwnerError, type EventsResult, type TurnEvent, type TurnSnapshot } from "../src/owner";
import { OwnerSessionController } from "../src/session-controller";
import { joinReplyText } from "../src/state-delta";
import { liveTurnReply, startMockOwner } from "./mock-owner";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const text = (value: string): TurnEvent => ({ kind: "assistant_text", text: value });
const tool = (id: string, status: string): TurnEvent => ({
  kind: "tool_call_update",
  tool_call_id: id,
  title: null,
  status,
});

/** Holds a turn the way the real owner does: a short queue, with older reply text folded into one event. */
class FakeOwner {
  readonly asked: Array<{ turnId: string | null; cursor: number }> = [];
  /** Events sent back, over all calls. */
  sent = 0;
  failure: OwnerError | null = null;
  private folded = "";
  private queue: TurnEvent[] = [];
  private turn: TurnSnapshot | null = null;

  constructor(private readonly capacity = 128) {}

  begin(id: string): void {
    this.folded = "";
    this.queue = [];
    this.turn = {
      id, active: true, stopping: false, stop_reason: null, error: null,
      cursor: 0, dropped: false, events: [], permissions: [],
    };
  }

  change(fields: Partial<TurnSnapshot>): void {
    if (this.turn) this.turn = { ...this.turn, ...fields };
  }

  push(...events: TurnEvent[]): void {
    for (const event of events) {
      this.queue.push(event);
      this.change({ cursor: (this.turn?.cursor ?? 0) + 1 });
      if (this.queue.length > this.capacity) this.folded += this.queue.shift()?.text ?? "";
    }
  }

  async events(turnId?: string | null, cursor = 0): Promise<EventsResult> {
    this.asked.push({ turnId: turnId ?? null, cursor });
    if (this.failure) throw this.failure;
    const reply = liveTurnReply(this.turn && { ...this.turn, events: this.queue }, turnId ?? undefined, cursor);
    if (typeof reply.error === "string") throw new OwnerError(reply.error, "owner");
    const result = structuredClone(reply.result) as EventsResult;
    if (result.turn && cursor < result.turn.cursor - this.queue.length && this.folded) {
      result.turn.events.unshift(text(this.folded));
    }
    this.sent += result.turn?.events.length ?? 0;
    return result;
  }
}

describe("LiveTurnReader", () => {
  test("a long reply is read once, not once per poll", async () => {
    const owner = new FakeOwner();
    const reader = new LiveTurnReader(owner);
    owner.begin("t1");
    let expected = "";
    for (let i = 0; i < 2_000; i += 1) {
      owner.push(text(`${i} `));
      expected += `${i} `;
      const turn = await reader.read();
      expect(turn?.cursor).toBe(i + 1);
      if (i % 200 === 0) expect(joinReplyText(turn?.events ?? [])).toEqual([text(expected)]);
    }
    expect(joinReplyText((await reader.read())?.events ?? [])).toEqual([text(expected)]);
    expect(owner.sent).toBe(2_000);
  });

  test("a finished turn is not sent again, but its end and its permissions are seen", async () => {
    const owner = new FakeOwner();
    const reader = new LiveTurnReader(owner);
    owner.begin("t1");
    owner.push(text("done"));
    const first = await reader.read();
    const permission = { permission_id: 1, tool_call: { title: "Run" }, options: [] };
    owner.change({ permissions: [permission] });
    expect((await reader.read())?.permissions).toEqual([permission]);
    owner.change({ permissions: [], active: false, stop_reason: "end_turn" });
    const last = await reader.read();
    expect(last).toMatchObject({ active: false, stop_reason: "end_turn", permissions: [] });
    expect(last?.events).toBe(first?.events as TurnEvent[]);
    expect(owner.sent).toBe(1);
  });

  test("a reader that fell behind the owner's queue starts over without losing text", async () => {
    const owner = new FakeOwner(8);
    const reader = new LiveTurnReader(owner);
    owner.begin("t1");
    owner.push(text("a "));
    await reader.read();
    let expected = "a ";
    for (let i = 0; i < 50; i += 1) {
      owner.push(text(`${i} `));
      expected += `${i} `;
    }
    const turn = await reader.read();
    expect(joinReplyText(turn?.events ?? [])).toEqual([text(expected)]);
    // The gap is filled, so nothing is missing from what the client sees.
    expect(turn?.dropped).toBe(false);
  });

  test("one event too far behind is noticed although the event count still fits", async () => {
    const owner = new FakeOwner(8);
    const reader = new LiveTurnReader(owner);
    owner.begin("t1");
    owner.push(text("a "), text("b "));
    await reader.read();
    // "a ", "b " and "0 " come back folded into one event, in front of the eight queued ones.
    for (let i = 0; i < 9; i += 1) owner.push(text(`${i} `));
    expect(joinReplyText((await reader.read())?.events ?? [])).toEqual([text("a b 0 1 2 3 4 5 6 7 8 ")]);
  });

  test("an agent that keeps outrunning the queue costs one request per read, until it slows down", async () => {
    const owner = new FakeOwner();
    const reader = new LiveTurnReader(owner);
    owner.begin("t1");
    let expected = "";
    const stream = (count: number) => {
      for (let i = 0; i < count; i += 1) {
        owner.push(text(`${i} `));
        expected += `${i} `;
      }
    };
    const requests: number[] = [];
    for (const count of [1, 300, 300, 300, 5, 5, 0]) {
      stream(count);
      const before = owner.asked.length;
      expect(joinReplyText((await reader.read())?.events ?? [])).toEqual([text(expected)]);
      requests.push(owner.asked.length - before);
    }
    expect(requests).toEqual([1, 2, 1, 1, 1, 1, 1]);
    expect(owner.asked.map(({ turnId }) => turnId !== null)).toEqual([false, true, false, false, false, false, true, true]);
  });

  test("a new turn, or none after a restart, replaces the held one", async () => {
    const owner = new FakeOwner();
    const reader = new LiveTurnReader(owner);
    expect(await reader.read()).toBeNull();
    owner.begin("t1");
    owner.push(text("old"), text("er"));
    await reader.read();
    owner.begin("t2");
    owner.push(text("new"));
    expect(await reader.read()).toMatchObject({ id: "t2", events: [text("new")] });
    const restarted = new LiveTurnReader({
      events: async (id) => {
        if (id) throw new OwnerError("Unknown live turn", "owner");
        return { turn: null };
      },
    });
    expect(await restarted.read()).toBeNull();
  });

  test("many tool updates are folded by a full read instead of piling up", async () => {
    const owner = new FakeOwner(16);
    const reader = new LiveTurnReader(owner);
    owner.begin("t1");
    let longest = 0;
    for (let i = 0; i < 3_000; i += 1) {
      owner.push(tool(`call-${i % 5}`, `step ${i}`));
      longest = Math.max(longest, (await reader.read())?.events.length ?? 0);
    }
    expect(longest).toBeLessThanOrEqual(16 + MAX_ADDED_EVENTS + 1);
    expect(owner.sent).toBeLessThan(3_000 * 1.2);
  });

  test("a reply that does not continue the held turn is not trusted", async () => {
    const whole: TurnSnapshot = {
      id: "t1", active: true, stopping: false, stop_reason: null, error: null,
      cursor: 2, dropped: false, events: [text("a"), text("b")], permissions: [],
    };
    // An owner that ignores the cursor repeats everything it holds.
    const reader = new LiveTurnReader({ events: async () => ({ turn: structuredClone(whole) }) });
    await reader.read();
    expect((await reader.read())?.events).toEqual([text("a"), text("b")]);
  });

  test("a lost connection is reported, and the next read continues", async () => {
    const owner = new FakeOwner();
    const reader = new LiveTurnReader(owner);
    owner.begin("t1");
    owner.push(text("a"));
    await reader.read();
    owner.failure = new OwnerError("gone", "transport", true);
    await expect(reader.read()).rejects.toBe(owner.failure);
    // A failure must not turn into a second, full request.
    expect(owner.asked).toHaveLength(2);
    owner.failure = null;
    owner.push(text("b"));
    expect((await reader.read())?.events).toEqual([text("ab")]);
  });

  test("idle polls reuse the held snapshot identity without reallocating", async () => {
    const owner = new FakeOwner();
    const reader = new LiveTurnReader(owner);
    owner.begin("t1");
    owner.push(text("steady"));
    const first = await reader.read();
    const second = await reader.read();
    const third = await reader.read();
    expect(second).toBe(first);
    expect(third).toBe(first);

    owner.change({ active: false, stop_reason: "end_turn" });
    const ended1 = await reader.read();
    expect(ended1).not.toBe(first);
    const ended2 = await reader.read();
    expect(ended2).toBe(ended1);
  });

  test("incremental boundary folding matches full joinReplyText across mixed tool and text runs", async () => {
    const owner = new FakeOwner();
    const reader = new LiveTurnReader(owner);
    owner.begin("t1");
    const rawAll: TurnEvent[] = [];
    const batches: TurnEvent[][] = [
      [text("hello ")],
      [text("world"), text("!")],
      [tool("c1", "running"), text(" after-tool")],
      [text(" more"), { kind: "assistant_text", text: "tagged", meta: "1" } as unknown as TurnEvent, text(" tail")],
      [text(" end")],
    ];
    for (const batch of batches) {
      owner.push(...batch);
      rawAll.push(...batch);
      const snap = await reader.read();
      expect(snap?.events).toEqual(joinReplyText(rawAll));
    }
  });
});

test("the session controller polls a finished turn without fetching its reply again", async () => {
  const mock = await startMockOwner();
  cleanups.push(() => mock.close());
  mock.setTurn({
    id: "t1", active: false, stopping: false, stop_reason: "end_turn", error: null,
    cursor: 1, dropped: false, events: [text("x".repeat(1_000))], permissions: [],
  });
  const ctrl = new OwnerSessionController({
    id: "s1",
    owner: new OwnerClient(mock.stateDir),
    hostLocation: { endpoint: "", host_id: "host" },
  });
  cleanups.push(() => ctrl.dispose());
  await ctrl.init();
  await ctrl.sync();
  await ctrl.sync();
  const asked = mock.calls.filter((call) => call.op === "events").map(({ turn_id, cursor }) => ({ turn_id, cursor }));
  expect(asked).toEqual([{ turn_id: undefined, cursor: 0 }, { turn_id: "t1", cursor: 1 }, { turn_id: "t1", cursor: 1 }]);
  expect(ctrl.snapshot().turn?.events[0]?.text).toHaveLength(1_000);
});
