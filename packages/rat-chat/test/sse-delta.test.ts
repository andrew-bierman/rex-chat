import { describe, expect, test } from "bun:test";
import type { ChatStateSnapshot } from "../src/server";
import { createChatStateDeltaFormatter } from "../src/session-controller";

function makeSnapshot(overrides: Partial<ChatStateSnapshot> = {}): ChatStateSnapshot {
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

describe("createChatStateDeltaFormatter", () => {
  test("sends full history and turn events on initial frame, then elides unchanged history and turn events", () => {
    const format = createChatStateDeltaFormatter();

    const turn1 = { prompt: "hi", reply: "hello" };
    const activeTurn = {
      id: "t1",
      active: true,
      stopping: false,
      stop_reason: null,
      error: null,
      cursor: 1,
      dropped: false,
      events: [{ kind: "assistant_text" as const, text: "Working" }],
      permissions: [],
    };

    const first = format(makeSnapshot({ history: [turn1], turn: activeTurn, revision: 1 }));
    expect(first.history_from).toBe(0);
    expect(first.history).toEqual([turn1]);
    expect(first.turn?.events).toEqual(activeTurn.events);

    // Same history and same turn (id, cursor, events.length) -> status/offers change only
    const second = format(
      makeSnapshot({
        history: [turn1],
        turn: { ...activeTurn, stopping: true },
        status: "Stop requested",
        revision: 2,
      }),
    );
    expect(second.history_from).toBe(1);
    expect(second.history).toEqual([]);
    expect(second.turn?.events).toBeNull();
    expect(second.turn?.stopping).toBe(true);

    // Turn events grew -> sends full events, still elides unchanged history
    const grownEvents = [
      { kind: "assistant_text" as const, text: "Working" },
      { kind: "assistant_text" as const, text: " more" },
    ];
    const third = format(
      makeSnapshot({
        history: [turn1],
        turn: { ...activeTurn, cursor: 2, events: grownEvents },
        revision: 3,
      }),
    );
    expect(third.history_from).toBe(1);
    expect(third.history).toEqual([]);
    expect(third.turn?.events).toEqual(grownEvents);

    // History grew by one turn -> sends only the new turn
    const turn2 = { prompt: "next", reply: "done" };
    const fourth = format(
      makeSnapshot({
        history: [turn1, turn2],
        turn: null,
        revision: 4,
      }),
    );
    expect(fourth.history_from).toBe(1);
    expect(fourth.history).toEqual([turn2]);
    expect(fourth.turn).toBeNull();
  });

  test("falls back to history_from: 0 if history length shrinks", () => {
    const format = createChatStateDeltaFormatter();
    const turn1 = { prompt: "a", reply: "b" };
    const turn2 = { prompt: "c", reply: "d" };

    format(makeSnapshot({ history: [turn1, turn2], revision: 1 }));
    const reset = format(makeSnapshot({ history: [turn1], revision: 2 }));
    expect(reset.history_from).toBe(0);
    expect(reset.history).toEqual([turn1]);
  });
});
