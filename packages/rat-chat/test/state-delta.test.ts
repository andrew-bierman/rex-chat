import { describe, expect, test } from "bun:test";
import type { TurnEvent, TurnSnapshot } from "../src/owner";
import type { ChatStateSnapshot } from "../src/server";
import {
  applyStateDelta,
  createStateDeltaEncoder,
  joinReplyText,
  resumedHistoryLength,
  type StateDelta,
} from "../src/state-delta";

const text = (value: string): TurnEvent => ({ kind: "assistant_text", text: value });
const tool = (id: string, status: string): TurnEvent => ({
  kind: "tool_call",
  tool_call_id: id,
  title: `Run ${id}`,
  status,
});

function makeTurn(overrides: Partial<TurnSnapshot> = {}): TurnSnapshot {
  return {
    id: "t1",
    active: true,
    stopping: false,
    stop_reason: null,
    error: null,
    cursor: 0,
    dropped: false,
    events: [],
    permissions: [],
    ...overrides,
  };
}

function makeState(overrides: Partial<ChatStateSnapshot> = {}): ChatStateSnapshot {
  return {
    session: "acp-1",
    capabilities: {},
    status: "Ready",
    blocked: false,
    history: [],
    pending: null,
    pending_files: 0,
    turn: null,
    offers: [],
    revision: 0,
    submission: null,
    ...overrides,
  };
}

/** What a delta client should hold: the same state, with neighbouring text joined. */
function joined(snap: ChatStateSnapshot): ChatStateSnapshot {
  return snap.turn ? { ...snap, turn: { ...snap.turn, events: joinReplyText(snap.turn.events) } } : snap;
}

const overTheWire = (delta: StateDelta) => JSON.parse(JSON.stringify(delta)) as StateDelta;

/** The owner's queue: the oldest events fold into one text and one entry per tool. */
function ownerEvents(all: TurnEvent[], limit: number): TurnEvent[] {
  const evicted = all.slice(0, Math.max(0, all.length - limit));
  const tools = evicted.filter((e) => e.kind !== "assistant_text");
  const folded = evicted.filter((e) => e.kind === "assistant_text").map((e) => e.text ?? "").join("");
  return [...tools, ...(folded ? [text(folded)] : []), ...all.slice(evicted.length)];
}

describe("state deltas", () => {
  test("a growing reply sends only the new text, even after the owner folds old events", () => {
    const encode = createStateDeltaEncoder();
    const all: TurnEvent[] = [];
    const history = [{ prompt: "p", reply: "r".repeat(50_000) }];
    let client: ChatStateSnapshot | null = null;
    for (let i = 0; i < 40; i += 1) {
      all.push(text(`token-${i} `));
      const snap = makeState({ history, turn: makeTurn({ cursor: i + 1, events: ownerEvents(all, 8) }) });
      const { delta } = encode(snap);
      if (i > 0) {
        expect(delta.history).toEqual([]);
        expect(delta.turn).toMatchObject({ events_from: 1, append_text: `token-${i} `, events: [] });
      }
      client = applyStateDelta(client, overTheWire(delta));
      expect(client).toEqual(joined(snap));
    }
  });

  test("rebuilds every state across random turns, tools, folding and skipped frames", () => {
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * n);
    };
    for (let run = 0; run < 40; run += 1) {
      const encode = createStateDeltaEncoder();
      let client: ChatStateSnapshot | null = null;
      let history: ChatStateSnapshot["history"] = [];
      let all: TurnEvent[] = [];
      let turnNumber = 0;
      for (let step = 0; step < 60; step += 1) {
        const action = random(10);
        if (action < 6) all = [...all, text("é🦀x".slice(0, 1 + random(3)))];
        else if (action < 8) all = [...all, tool(`tool-${step}`, "pending")];
        else if (action === 8) all = [...all, { kind: "rich_content", block: { type: "image", n: step } }];
        else {
          history = [...history, { prompt: `p${turnNumber}`, reply: "done" }];
          turnNumber += 1;
          all = [];
        }
        // A stream that is not being read skips states; the next frame covers them.
        if (random(3) === 0) continue;
        const turn = makeTurn({ id: `t${turnNumber}`, cursor: all.length, events: ownerEvents(all, 5) });
        const snap = makeState({ history, revision: step, turn: random(8) === 0 ? null : turn });
        client = applyStateDelta(client, overTheWire(encode(snap).delta));
        expect(client).toEqual(JSON.parse(JSON.stringify(joined(snap))));
      }
    }
  });

  test("a changed tool resends from that tool on", () => {
    const encode = createStateDeltaEncoder();
    encode(makeState({ turn: makeTurn({ events: [text("a"), tool("x", "pending"), text("b")] }) }));
    const { delta } = encode(makeState({ turn: makeTurn({ events: [text("a"), tool("x", "completed"), text("b")] }) }));
    expect(delta.turn?.events_from).toBe(1);
    expect(delta.turn?.append_text).toBeUndefined();
    expect(delta.turn?.events).toEqual([tool("x", "completed"), text("b")]);
  });

  test("a changed field beyond kind/text/tool_call_id/title/status resends from that event", () => {
    const encode = createStateDeltaEncoder();
    const first: TurnEvent = { kind: "tool_call_update", tool_call_id: "x", title: "Run x", status: "pending", raw: "one" };
    encode(makeState({ turn: makeTurn({ events: [first] }) }));
    // A distinct object with the same checked fields but a different extra field
    // must not be treated as unchanged by the cached comparison.
    const { delta } = encode(
      makeState({ turn: makeTurn({ events: [{ ...first, raw: "two" }] }) }),
    );
    expect(delta.turn?.events_from).toBe(0);
    expect(delta.turn?.events).toEqual([{ ...first, raw: "two" }]);
    // And a distinct object identical in every field is still recognised as unchanged.
    const { delta: again } = encode(
      makeState({ turn: makeTurn({ events: [{ ...first, raw: "two" }] }) }),
    );
    expect(again.turn?.events_from).toBe(1);
    expect(again.turn?.events).toEqual([]);
  });

  test("an event mutated in place after being sent resends, and an unmutated reuse does not", () => {
    const encode = createStateDeltaEncoder();
    const event: TurnEvent = { kind: "tool_call_update", tool_call_id: "x", title: "Run x", status: "pending", raw: "one" };
    encode(makeState({ turn: makeTurn({ events: [event] }) }));
    // The same object, mutated in place: the client still holds "one".
    event.raw = "two";
    const { delta } = encode(makeState({ turn: makeTurn({ events: [event] }) }));
    expect(delta.turn?.events_from).toBe(0);
    expect(delta.turn?.events).toEqual([{ ...event, raw: "two" }]);
    // Reusing the same object without mutating it is unchanged.
    const { delta: again } = encode(makeState({ turn: makeTurn({ events: [event] }) }));
    expect(again.turn?.events_from).toBe(1);
    expect(again.turn?.events).toEqual([]);
  });

  test("two streams sharing a mutated event each resend the change", () => {
    const encodeA = createStateDeltaEncoder();
    const encodeB = createStateDeltaEncoder();
    const event: TurnEvent = { kind: "tool_call_update", tool_call_id: "x", title: "Run x", status: "pending", raw: "one" };
    encodeA(makeState({ turn: makeTurn({ events: [event] }) }));
    encodeB(makeState({ turn: makeTurn({ events: [event] }) }));
    // The shared event object is mutated in place, as snapshot() returns this.turn.
    event.raw = "two";
    const { delta: a } = encodeA(makeState({ turn: makeTurn({ events: [event] }) }));
    expect(a.turn?.events_from).toBe(0);
    expect(a.turn?.events).toEqual([{ ...event, raw: "two" }]);
    // B still holds "one"; A's encode must not have overwritten B's sent form.
    const { delta: b } = encodeB(makeState({ turn: makeTurn({ events: [event] }) }));
    expect(b.turn?.events_from).toBe(0);
    expect(b.turn?.events).toEqual([{ ...event, raw: "two" }]);
    // And neither stream resends it again without a further change.
    expect(encodeA(makeState({ turn: makeTurn({ events: [event] }) })).delta.turn?.events_from).toBe(1);
    expect(encodeB(makeState({ turn: makeTurn({ events: [event] }) })).delta.turn?.events_from).toBe(1);
  });

  test("a new turn never builds on the events of the one before", () => {
    const encode = createStateDeltaEncoder();
    encode(makeState({ turn: makeTurn({ id: "t1", events: [text("same")] }) }));
    const { delta } = encode(makeState({ turn: makeTurn({ id: "t2", events: [text("same, more")] }) }));
    expect(delta.turn).toMatchObject({ events_from: 0, events: [text("same, more")] });
  });

  test("a returning client gets only the turns it missed", () => {
    const one = { prompt: "1", reply: "a" };
    const two = { prompt: "2", reply: "b" };
    const before = createStateDeltaEncoder()(makeState({ history: [one] }));
    const held = applyStateDelta(null, before.delta);
    const after = makeState({ history: [one, two] });

    const { delta } = createStateDeltaEncoder(before.id)(after);
    expect(delta).toMatchObject({ history_from: 1, history: [two] });
    expect(applyStateDelta(held, delta)).toEqual(after);
  });

  test("an id from another history, session or format sends everything", () => {
    const snap = makeState({ history: [{ prompt: "1", reply: "a" }] });
    const { id } = createStateDeltaEncoder()(snap);
    expect(resumedHistoryLength(snap, id)).toBe(1);
    expect(resumedHistoryLength(makeState({ history: [{ prompt: "1", reply: "other" }] }), id)).toBe(0);
    expect(resumedHistoryLength({ ...snap, session: "acp-2" }, id)).toBe(0);
    expect(resumedHistoryLength(makeState(), id)).toBe(0);
    for (const bad of [null, "", "1", "1-xyz", `-1-${"0".repeat(16)}`]) {
      expect(resumedHistoryLength(snap, bad)).toBe(0);
    }
  });

  test("a frame that does not follow from the client's state is refused", () => {
    const base = { ...makeState(), history_from: 0, turn: null };
    expect(applyStateDelta(null, { ...base, history_from: 2 })).toBeNull();
    expect(applyStateDelta(null, { ...base, turn: { ...makeTurn(), events_from: 1 } })).toBeNull();
    expect(applyStateDelta(null, { ...base, turn: { ...makeTurn(), events_from: 0, append_text: "x" } })).toBeNull();
  });
});
