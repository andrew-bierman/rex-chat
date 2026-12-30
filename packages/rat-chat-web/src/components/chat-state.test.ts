import { describe, expect, it } from "bun:test";
import type { ChatState } from "../api/types";
import {
  canSendPrompt,
  canStopTurn,
  emptyStateCopy,
  extractLiveTurnView,
  isSendSettled,
  isTrustedClick,
  mapToolStatusToPartState,
  mergeChatState,
} from "./chat-state";

function makeState(overrides: Partial<ChatState> = {}): ChatState {
  return {
    session: "s-1",
    capabilities: { resourceLink: true, embeddedContext: true, image: true },
    status: "Ready",
    blocked: false,
    history: [],
    history_from: 0,
    pending: null,
    pending_files: 0,
    turn: null,
    offers: [],
    revision: 1,
    submission: null,
    ...overrides,
  };
}

describe("permission & UI state gating", () => {
  it("strictly requires event.isTrusted === true", () => {
    expect(isTrustedClick({ isTrusted: true })).toBe(true);
    expect(isTrustedClick({ isTrusted: false })).toBe(false);
    expect(isTrustedClick({})).toBe(false);
    expect(isTrustedClick(null)).toBe(false);
  });

  it("gates send and stop buttons correctly", () => {
    const idle = makeState();
    expect(
      canSendPrompt({
        state: idle,
        text: "hello",
        attachmentsCount: 0,
        writing: false,
        awaitingSend: false,
        readingAttachments: 0,
        uncertain: false,
      }),
    ).toBe(true);

    expect(
      canSendPrompt({
        state: idle,
        text: "   ",
        attachmentsCount: 0,
        writing: false,
        awaitingSend: false,
        readingAttachments: 0,
        uncertain: false,
      }),
    ).toBe(false);

    const active = makeState({
      turn: { id: "t-1", cursor: 1, active: true, events: [] },
    });
    expect(
      canSendPrompt({
        state: active,
        text: "hello",
        attachmentsCount: 0,
        writing: false,
        awaitingSend: false,
        readingAttachments: 0,
        uncertain: false,
      }),
    ).toBe(false);

    expect(canStopTurn({ state: active, writing: false, uncertain: false })).toBe(true);
    expect(canStopTurn({ state: active, writing: true, uncertain: false })).toBe(false);
    expect(
      canStopTurn({
        state: makeState({
          turn: { id: "t-1", cursor: 1, active: true, stopping: true, events: [] },
        }),
        writing: false,
        uncertain: false,
      }),
    ).toBe(false);
  });

  it("ignores stale revisions and reuses unchanged turn events when events === null", () => {
    const prev = makeState({
      revision: 5,
      turn: {
        id: "t-1",
        cursor: 2,
        active: true,
        events: [{ kind: "assistant_text", text: "partial" }],
      },
    });

    expect(mergeChatState(prev, makeState({ revision: 4 }), [])).toBeNull();

    const unchanged = mergeChatState(
      prev,
      makeState({
        revision: 6,
        turn: { id: "t-1", cursor: 2, active: true, events: null },
      }),
      [],
    );
    expect(unchanged?.state.turn?.events).toEqual([
      { kind: "assistant_text", text: "partial" },
    ]);
  });

  it("joins a thought that streams in several chunks and keeps separate thoughts apart", () => {
    const thought = (text: string) =>
      ({ kind: "rich_content", block: { source: "thought", content: { type: "text", text } } }) as const;
    const view = extractLiveTurnView({
      id: "t-3",
      cursor: 5,
      active: true,
      events: [
        thought("Let me "),
        thought("check"),
        { kind: "tool_call", tool_call_id: "tc-1", title: "Read", status: "completed" },
        thought("Now "),
        thought("answer"),
      ],
    });
    expect(view.thoughts).toEqual(["Let me check", "Now answer"]);
  });

  it("extracts thoughts, tools, and streaming assistant text from live turn events", () => {
    const view = extractLiveTurnView({
      id: "t-2",
      cursor: 3,
      active: true,
      events: [
        {
          kind: "rich_content",
          block: { source: "thought", content: { type: "text", text: "Thinking step" } },
        },
        {
          kind: "tool_call",
          tool_call_id: "tc-1",
          title: "Read file",
          status: "running",
        },
        {
          kind: "tool_call_update",
          tool_call_id: "tc-1",
          status: "completed",
        },
        { kind: "assistant_text", text: "Hello " },
        { kind: "assistant_text", text: "world" },
      ],
    });

    expect(view.thoughts).toEqual(["Thinking step"]);
    expect(view.assistantText).toBe("Hello world");
    expect(view.tools).toEqual([
      {
        tool_call_id: "tc-1",
        title: "Read file",
        status: "completed",
        content: undefined,
        rawInput: undefined,
        rawOutput: undefined,
      },
    ]);
    expect(mapToolStatusToPartState("completed")).toBe("output-available");
    expect(mapToolStatusToPartState("approval-requested")).toBe("approval-requested");
  });
});

describe("mergeChatState history", () => {
  const turn = (n: number) => ({ prompt: `p${n}`, reply: `r${n}` });

  it("keeps object identity for unchanged turns when history is resent", () => {
    const prior = [turn(0), turn(1)];
    const merged = mergeChatState(
      null,
      makeState({ history_from: 0, history: [turn(0), turn(1), turn(2)] }),
      prior,
    );
    expect(merged?.completedTurns[0]).toBe(prior[0]);
    expect(merged?.completedTurns[1]).toBe(prior[1]);
    expect(merged?.completedTurns).toHaveLength(3);
  });

  it("appends only the turns it has not seen when history_from overlaps", () => {
    const merged = mergeChatState(
      makeState({ revision: 1 }),
      makeState({ revision: 2, history_from: 1, history: [turn(1), turn(2), turn(3)] }),
      [turn(0), turn(1)],
    );
    expect(merged?.completedTurns).toEqual([turn(0), turn(1), turn(2), turn(3)]);
  });

  it("appends everything when history_from continues exactly where it left off", () => {
    const merged = mergeChatState(
      null,
      makeState({ history_from: 2, history: [turn(2)] }),
      [turn(0), turn(1)],
    );
    expect(merged?.completedTurns).toEqual([turn(0), turn(1), turn(2)]);
  });

  it("adds nothing when the incoming history is already known", () => {
    const known = [turn(0), turn(1)];
    const merged = mergeChatState(
      null,
      makeState({ history_from: 0, history: [turn(0), turn(1)] }),
      known,
    );
    expect(merged?.completedTurns).toEqual(known);
    // The caller's array is never mutated.
    expect(merged?.completedTurns).not.toBe(known);
  });

  it("takes the incoming version of a turn that kept growing", () => {
    const grown = { prompt: "p1", reply: "r1 and the rest" };
    const merged = mergeChatState(null, makeState({ history: [turn(0), grown] }), [turn(0), turn(1)]);
    expect(merged?.completedTurns).toEqual([turn(0), grown]);
  });

  it("drops turns the server no longer reports", () => {
    const merged = mergeChatState(null, makeState({ history: [turn(2)] }), [turn(0), turn(1)]);
    expect(merged?.completedTurns).toEqual([turn(2)]);
  });

  it("does not splice in turns from beyond a gap", () => {
    const merged = mergeChatState(
      null,
      makeState({ history_from: 5, history: [turn(5)] }),
      [turn(0)],
    );
    expect(merged?.completedTurns).toEqual([turn(0)]);
  });

  it("asks for a resync when events are elided but the turn moved on", () => {
    const prev = makeState({
      revision: 5,
      turn: { id: "t-1", cursor: 2, active: true, events: [{ kind: "assistant_text", text: "a" }] },
    });
    const elided = (id: string, cursor: number) =>
      makeState({ revision: 6, turn: { id, cursor, active: true, events: null } });

    expect(mergeChatState(prev, elided("t-1", 3), [])).toBeNull();
    expect(mergeChatState(prev, elided("t-2", 2), [])).toBeNull();
    expect(mergeChatState(makeState({ revision: 5 }), elided("t-1", 2), [])).toBeNull();
    expect(mergeChatState(null, elided("t-1", 2), [])).toBeNull();
  });
});

describe("canSendPrompt", () => {
  const base: Parameters<typeof canSendPrompt>[0] = {
    state: makeState(),
    text: "hello",
    attachmentsCount: 0,
    writing: false,
    awaitingSend: false,
    readingAttachments: 0,
    uncertain: false,
  };

  it("allows text or attachments on an idle session", () => {
    expect(canSendPrompt(base)).toBe(true);
    expect(canSendPrompt({ ...base, text: "   ", attachmentsCount: 1 })).toBe(true);
    expect(canSendPrompt({ ...base, text: "   " })).toBe(false);
  });

  it("refuses while anything is in flight or unresolved", () => {
    const blockers: Array<Partial<typeof base>> = [
      { state: null },
      { writing: true },
      { awaitingSend: true },
      { readingAttachments: 1 },
      { uncertain: true },
      { state: makeState({ blocked: true }) },
      { state: makeState({ pending: "earlier prompt" }) },
      { state: makeState({ turn: { id: "t", cursor: 0, active: true, events: [] } }) },
    ];
    for (const blocker of blockers) {
      expect(canSendPrompt({ ...base, ...blocker })).toBe(false);
    }
  });

  it("allows sending once the previous turn is no longer active", () => {
    const state = makeState({ turn: { id: "t", cursor: 4, active: false, events: [] } });
    expect(canSendPrompt({ ...base, state })).toBe(true);
  });
});

describe("emptyStateCopy", () => {
  it("only says ready once a state has loaded", () => {
    expect(emptyStateCopy(true, "").title).toBe("Ready to chat");
    expect(emptyStateCopy(true, "Live event stream disconnected.").title).toBe("Ready to chat");
    expect(emptyStateCopy(false, "")).toEqual({
      title: "Connecting…",
      description: "Waiting for the chat session.",
    });
    expect(emptyStateCopy(false, "Unauthorized")).toEqual({
      title: "Chat unavailable",
      description: "Unauthorized",
    });
  });
});

describe("isSendSettled", () => {
  it("recognizes an outcome that arrived before the POST response", () => {
    expect(isSendSettled(makeState({ revision: 5, submission: "rejected" }), 4)).toBe(true);
  });

  it("ignores the outcome of an earlier send", () => {
    expect(isSendSettled(makeState({ revision: 3, submission: "complete" }), 4)).toBe(false);
  });

  it("waits while the send is pending or has no outcome", () => {
    expect(isSendSettled(makeState({ revision: 4, pending: "hi", submission: "complete" }), 4)).toBe(false);
    expect(isSendSettled(makeState({ revision: 4, submission: null }), 4)).toBe(false);
    expect(isSendSettled(null, 4)).toBe(false);
  });
});
