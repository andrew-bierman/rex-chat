import { OwnerError, type OwnerClient, type TurnEvent, type TurnSnapshot } from "./owner";
import { joinReplyText } from "./state-delta";

/**
 * How many events may be added to a full read before the next one. Text joins
 * into one event, but every tool update is its own. The owner folds the old
 * ones together, so a full read brings a long list back down.
 */
export const MAX_ADDED_EVENTS = 256;

/** How many events the owner queues. See `MAX_EVENTS` in rust/rat-core/src/wire/interaction.rs. */
export const OWNER_QUEUED_EVENTS = 128;

function isPlainReplyText(event: TurnEvent): event is TurnEvent & { text: string } {
  return event.kind === "assistant_text" && typeof event.text === "string" && Object.keys(event).length === 2;
}

/**
 * Appends `added` onto an already `joinReplyText`-folded `foldedPrefix` in O(Δ)
 * without re-scanning historical tool-call events with `Object.keys(...)`.
 */
function appendFoldedTurnEvents(foldedPrefix: TurnEvent[], rawAdded: TurnEvent[]): TurnEvent[] {
  const added = joinReplyText(rawAdded);
  if (added.length === 0) return foldedPrefix;
  if (foldedPrefix.length === 0) return added;
  const lastIdx = foldedPrefix.length - 1;
  const last = foldedPrefix[lastIdx]!;
  const firstAdded = added[0]!;
  if (isPlainReplyText(last) && isPlainReplyText(firstAdded)) {
    const out = new Array<TurnEvent>(foldedPrefix.length + added.length - 1);
    for (let i = 0; i < lastIdx; i += 1) out[i] = foldedPrefix[i]!;
    out[lastIdx] = { kind: "assistant_text", text: last.text + firstAdded.text };
    for (let j = 1; j < added.length; j += 1) out[lastIdx + j] = added[j]!;
    return out;
  }
  return foldedPrefix.concat(added);
}

/**
 * Follows the owner's live turn, asking only for what was added since the last
 * read. A turn is polled many times a second while it runs and goes on being
 * polled once it has ended, so reading all of it each time costs more the
 * longer the reply is.
 */
export class LiveTurnReader {
  private held: TurnSnapshot | null = null;
  private heldFolded = false;
  private fullReadAt = 0;
  /** How far the turn moved between the last two reads. */
  private lastAdded = 0;

  constructor(private readonly owner: Pick<OwnerClient, "events">) {}

  /** The whole latest turn. Calls must not overlap. */
  async read(): Promise<TurnSnapshot | null> {
    const held = this.held;
    // An agent that outran the queue last time probably did again. The owner
    // would send the whole turn, only for it to be asked for once more.
    const canAdd = held && held.events.length <= this.fullReadAt && this.lastAdded <= OWNER_QUEUED_EVENTS;
    let turn = canAdd ? await this.readAdded(held) : null;
    if (!turn) {
      ({ turn } = await this.owner.events(undefined, 0));
      this.heldFolded = false;
      this.fullReadAt = (turn?.events.length ?? 0) + MAX_ADDED_EVENTS;
    }
    this.lastAdded = turn && turn.id === held?.id ? turn.cursor - held.cursor : 0;
    this.held = turn;
    return turn;
  }

  /** The held turn brought up to date, or null when only a full read can do that. */
  private async readAdded(held: TurnSnapshot): Promise<TurnSnapshot | null> {
    let turn: TurnSnapshot | null;
    try {
      ({ turn } = await this.owner.events(held.id, held.cursor));
    } catch (err) {
      // The owner refuses a turn that a newer one has replaced.
      if (err instanceof OwnerError && err.code === "owner") return null;
      throw err;
    }
    // Each event moves the cursor by one, so a gap or a repeat shows in the
    // count. `dropped` means the owner no longer holds everything after ours.
    if (!turn || turn.id !== held.id || turn.dropped || turn.events.length !== turn.cursor - held.cursor) {
      return null;
    }
    if (turn.events.length === 0) {
      if (
        turn.cursor === held.cursor &&
        turn.active === held.active &&
        turn.stopping === held.stopping &&
        turn.stop_reason === held.stop_reason &&
        turn.error === held.error &&
        (turn.permissions?.length ?? 0) === 0 &&
        (held.permissions?.length ?? 0) === 0
      ) {
        return held;
      }
      return { ...turn, dropped: held.dropped, events: held.events };
    }
    let events: TurnEvent[];
    if (this.heldFolded) {
      events = appendFoldedTurnEvents(held.events, turn.events);
    } else {
      events = joinReplyText([...held.events, ...turn.events]);
      this.heldFolded = true;
    }
    return { ...turn, dropped: held.dropped, events };
  }
}
