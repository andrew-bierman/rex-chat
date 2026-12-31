import crypto from "node:crypto";
import type { ReplayTurn, TurnEvent, TurnSnapshot } from "./owner";
import type { ChatStateSnapshot } from "./server";

/**
 * A turn relative to the one in the previous frame. The new events are the
 * first `events_from` old ones, with `append_text` added to the last of those,
 * followed by `events`.
 */
export interface TurnDelta extends TurnSnapshot {
  events_from: number;
  append_text?: string;
}

/** A state relative to the previous frame. `history` replaces everything from `history_from` on. */
export interface StateDelta extends Omit<ChatStateSnapshot, "turn"> {
  history_from: number;
  turn: TurnDelta | null;
}

function isPlainText(event: TurnEvent): event is TurnEvent & { text: string } {
  if (event.kind !== "assistant_text" || typeof event.text !== "string") return false;
  let keys = 0;
  for (const key in event) {
    if (Object.prototype.hasOwnProperty.call(event, key)) {
      keys += 1;
      if (keys > 2) return false;
    }
  }
  return keys === 2;
}

/** The form in which `event` was last sent. The previous side of a diff must
 *  compare against that, not the object's current value: a caller may reuse
 *  and mutate an event object between frames, and the client still holds the
 *  form it was sent. The cache is per encoder: each stream diffs against
 *  what it sent, so one stream must not overwrite another's record for a
 *  shared event object. */
function sentSerializedEvent(cache: WeakMap<TurnEvent, string>, event: TurnEvent): string {
  let cached = cache.get(event);
  if (cached === undefined) {
    cached = JSON.stringify(event);
    cache.set(event, cached);
  }
  return cached;
}

/** The event's current form, recorded as the form sent for the next diff. */
function currentSerializedEvent(cache: WeakMap<TurnEvent, string>, event: TurnEvent): string {
  const serialized = JSON.stringify(event);
  cache.set(event, serialized);
  return serialized;
}

/**
 * Joins neighbouring reply text. The owner queues one event per token and folds
 * the oldest into another, so its raw list shifts with every token of a long
 * reply. Joined, the same reply only ever grows at the end.
 */
export function joinReplyText(events: TurnEvent[]): TurnEvent[] {
  const joined: TurnEvent[] = [];
  let parts: string[] = [];
  const flush = () => {
    if (parts.length > 0) joined.push({ kind: "assistant_text", text: parts.join("") });
    parts = [];
  };
  for (const event of events) {
    if (isPlainText(event)) {
      parts.push(event.text);
    } else {
      flush();
      joined.push(event);
    }
  }
  flush();
  return joined;
}

function sameEvent(cache: WeakMap<TurnEvent, string>, a: TurnEvent, b: TurnEvent): boolean {
  // Same reference, possibly mutated since it was sent: only the sent form
  // against the current form tells whether the client needs the change.
  if (a === b) return sentSerializedEvent(cache, a) === currentSerializedEvent(cache, b);
  if (a.kind !== b.kind || a.text !== b.text) return false;
  if (isPlainText(a) && isPlainText(b)) return true;
  if (a.tool_call_id !== b.tool_call_id || a.title !== b.title || a.status !== b.status) {
    return false;
  }
  return sentSerializedEvent(cache, a) === currentSerializedEvent(cache, b);
}

function diffEvents(
  cache: WeakMap<TurnEvent, string>,
  previous: TurnEvent[],
  next: TurnEvent[],
): Pick<TurnDelta, "events_from" | "append_text" | "events"> {
  const shared = Math.min(previous.length, next.length);
  let from = 0;
  while (from < shared && sameEvent(cache, previous[from], next[from])) from += 1;
  if (from < shared) {
    const before = previous[from];
    const after = next[from];
    if (isPlainText(before) && isPlainText(after) && after.text.startsWith(before.text)) {
      return {
        events_from: from + 1,
        append_text: after.text.slice(before.text.length),
        events: next.slice(from + 1),
      };
    }
  }
  return { events_from: from, events: next.slice(from) };
}

/** Names the first `length` turns. History is append-only, so the last of them stands for all. */
function historyId(session: string, history: ReplayTurn[], length: number): string {
  const last = history[length - 1];
  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify([session, last?.prompt ?? null, last?.reply ?? null]))
    .digest("hex")
    .slice(0, 16);
  return `${length}-${digest}`;
}

/** How many leading turns a returning client already holds, going by the last id it received. */
export function resumedHistoryLength(snap: ChatStateSnapshot, lastEventId: string | null): number {
  const match = /^(\d{1,9})-[0-9a-f]{16}$/.exec(lastEventId ?? "");
  if (!match) return 0;
  const length = Number(match[1]);
  if (length > snap.history.length) return 0;
  return historyId(snap.session, snap.history, length) === lastEventId ? length : 0;
}

export interface EncodedStateDelta {
  /** Sent as the SSE id. It depends only on the history, so it survives a service restart. */
  id: string;
  delta: StateDelta;
}

/**
 * Encodes the states sent on one stream, each relative to the one before.
 * Call it only for a state that is certain to be sent.
 */
export function createStateDeltaEncoder(
  lastEventId: string | null = null,
): (snap: ChatStateSnapshot) => EncodedStateDelta {
  let started = false;
  let id = "";
  let idSession = "";
  let sentLength = 0;
  let sentLast: ReplayTurn | undefined;
  let sentTurnId: string | null = null;
  let sentEvents: TurnEvent[] = [];
  const serializedEventCache = new WeakMap<TurnEvent, string>();

  return (snap) => {
    const { history, turn } = snap;
    let historyFrom: number;
    if (!started) {
      started = true;
      historyFrom = resumedHistoryLength(snap, lastEventId);
    } else {
      const extended = history.length >= sentLength && history[sentLength - 1] === sentLast;
      historyFrom = extended ? sentLength : 0;
    }
    const last = history[history.length - 1];
    if (id === "" || history.length !== sentLength || last !== sentLast || snap.session !== idSession) {
      id = historyId(snap.session, history, history.length);
      idSession = snap.session;
    }
    sentLength = history.length;
    sentLast = last;

    let turnDelta: TurnDelta | null = null;
    if (turn) {
      const events = joinReplyText(turn.events ?? []);
      const previous = turn.id === sentTurnId ? sentEvents : [];
      turnDelta = { ...turn, ...diffEvents(serializedEventCache, previous, events) };
      // Record every sent event's form, including ones past the first diff,
      // so the next diff compares against what was sent, not a mutated object.
      for (const event of events) currentSerializedEvent(serializedEventCache, event);
      sentEvents = events;
    } else {
      sentEvents = [];
    }
    sentTurnId = turn?.id ?? null;

    return { id, delta: { ...snap, history: history.slice(historyFrom), history_from: historyFrom, turn: turnDelta } };
  };
}

/**
 * Applies one frame to the state built from the frames before it. This is the
 * reference for clients. Null means the frame does not follow from `previous`;
 * reconnect without a `Last-Event-ID` to start over.
 */
export function applyStateDelta(previous: ChatStateSnapshot | null, delta: StateDelta): ChatStateSnapshot | null {
  const { history_from: historyFrom, turn: turnDelta, ...rest } = delta;
  const oldHistory = previous?.history ?? [];
  if (historyFrom > oldHistory.length) return null;
  const history = [...oldHistory.slice(0, historyFrom), ...delta.history];
  if (!turnDelta) return { ...rest, history, turn: null };

  const { events_from: eventsFrom, append_text: appendText, ...turn } = turnDelta;
  const oldEvents = previous?.turn?.id === turn.id ? previous.turn.events : [];
  if (eventsFrom > oldEvents.length) return null;
  const kept = oldEvents.slice(0, eventsFrom);
  if (appendText !== undefined) {
    const last = kept.pop();
    if (!last) return null;
    kept.push({ ...last, text: `${last.text ?? ""}${appendText}` });
  }
  return { ...rest, history, turn: { ...turn, events: [...kept, ...turnDelta.events] } };
}
