import type { ToolUIPart } from "ai";
import type {
  ActiveTurn,
  ChatState,
  CompletedTurn,
  RichEntry,
  ToolContent,
} from "../api/types";

export interface LiveToolItem {
  tool_call_id: string;
  title: string;
  status?: string;
  content?: ToolContent[];
  rawInput?: unknown;
  rawOutput?: unknown;
}

export interface LiveTurnView {
  thoughts: string[];
  assistantText: string;
  richBlocks: RichEntry[];
  tools: LiveToolItem[];
  dropped: boolean;
}

export function isTrustedClick(event: { isTrusted?: boolean } | null | undefined): boolean {
  return event?.isTrusted === true;
}

/** Where a state came from: a live stream frame, or the reply to a request. */
export type ChatStateOrigin = "stream" | "response";

export type ChatStateUpdate =
  | { kind: "applied"; state: ChatState; completedTurns: CompletedTurn[] }
  /** The current state is at least as new, so there is nothing to do. */
  | { kind: "stale" }
  /** A delta whose base is missing here. Only a full frame can catch up. */
  | { kind: "gap" };

/**
 * Applies an incoming state to the current one.
 *
 * The bridge bumps `revision` on user actions, not on every agent update, so a
 * reply and later stream frames can share a revision. It takes the reply in the
 * same tick as the bump, which makes any stream frame at that revision at least
 * as new. A reply that arrives after such a frame must not overwrite it.
 */
export function reconcileChatState(
  current: ChatState | null,
  incoming: ChatState,
  completedTurns: CompletedTurn[],
  origin: ChatStateOrigin,
): ChatStateUpdate {
  if (current) {
    if (incoming.revision < current.revision) return { kind: "stale" };
    if (origin === "response" && incoming.revision === current.revision) {
      return { kind: "stale" };
    }
  }

  const historyFrom = incoming.history_from ?? 0;
  if (historyFrom > completedTurns.length) return { kind: "gap" };

  let nextTurn = incoming.turn;
  if (nextTurn && nextTurn.events === null) {
    if (
      !current?.turn ||
      nextTurn.id !== current.turn.id ||
      nextTurn.cursor !== current.turn.cursor
    ) {
      return { kind: "gap" };
    }
    nextTurn = {
      ...nextTurn,
      events: current.turn.events,
    };
  }

  return {
    kind: "applied",
    state: {
      ...incoming,
      turn: nextTurn,
    },
    // The incoming turns are authoritative, not just longer: a mirrored
    // terminal revises its last reply as it grows and drops turns that scroll off.
    completedTurns: [...completedTurns.slice(0, historyFrom), ...incoming.history],
  };
}

/** Applies a stream frame, or returns null when it is stale or leaves a gap. */
export function mergeChatState(
  current: ChatState | null,
  incoming: ChatState,
  completedTurns: CompletedTurn[],
): { state: ChatState; completedTurns: CompletedTurn[] } | null {
  const update = reconcileChatState(current, incoming, completedTurns, "stream");
  if (update.kind !== "applied") return null;
  return { state: update.state, completedTurns: update.completedTurns };
}

/** Shortest time between two automatic resyncs. */
export const RESYNC_INTERVAL_MS = 1_000;

/**
 * How long to wait before the next resync. It is delayed rather than skipped:
 * after a gap there may be no later frame to trigger another one.
 */
export function resyncDelay(lastResyncAt: number | null, now: number): number {
  if (lastResyncAt === null) return 0;
  return Math.max(0, RESYNC_INTERVAL_MS - (now - lastResyncAt));
}

/**
 * Whether the state already holds the outcome of a send the server accepted at
 * `acceptedRevision`. The stream can deliver that outcome before the POST
 * response arrives, in which case the response itself is discarded as stale.
 */
export function isSendSettled(state: ChatState | null, acceptedRevision: number): boolean {
  return (
    state !== null &&
    state.revision >= acceptedRevision &&
    Boolean(state.submission) &&
    state.pending === null
  );
}

export function mapToolStatusToPartState(status?: string): ToolUIPart["state"] {
  switch (status?.toLowerCase()) {
    case "pending":
    case "queued":
      return "input-streaming";
    case "approval-requested":
    case "awaiting_approval":
      return "approval-requested";
    case "approval-responded":
      return "approval-responded";
    case "completed":
    case "complete":
    case "done":
    case "success":
      return "output-available";
    case "error":
    case "failed":
      return "output-error";
    case "denied":
    case "rejected":
    case "cancelled":
      return "output-denied";
    case "running":
    case "in_progress":
    default:
      return "input-available";
  }
}

export function extractLiveTurnView(turn: ActiveTurn): LiveTurnView {
  const thoughts: string[] = [];
  const richBlocks: RichEntry[] = [];
  const toolsMap = new Map<string, LiveToolItem>();
  let assistantText = "";
  let inThought = false;

  for (const event of turn.events ?? []) {
    const continuesThought = inThought;
    inThought = false;
    if (event.kind === "assistant_text") {
      assistantText += event.text;
    } else if (event.kind === "rich_content") {
      const block = event.block;
      if (block.source === "thought" && block.content?.type === "text" && typeof block.content.text === "string") {
        // Agents stream a thought a few characters at a time. Each run of
        // chunks is one thought, not one paragraph per chunk.
        if (continuesThought) {
          thoughts[thoughts.length - 1] += block.content.text;
        } else {
          thoughts.push(block.content.text);
        }
        inThought = true;
      } else if (block.source === "assistant" && block.content?.type === "text" && typeof block.content.text === "string") {
        assistantText += block.content.text;
      } else if (block.source !== "user_echo") {
        richBlocks.push(block);
      }
    } else if (event.kind === "tool_call" || event.kind === "tool_call_update") {
      const prior = toolsMap.get(event.tool_call_id);
      toolsMap.set(event.tool_call_id, {
        tool_call_id: event.tool_call_id,
        title: event.title ?? prior?.title ?? "Tool",
        status: event.status ?? prior?.status,
        content: event.content ?? prior?.content,
        rawInput: event.rawInput ?? prior?.rawInput,
        rawOutput: event.rawOutput ?? prior?.rawOutput,
      });
    }
  }

  return {
    thoughts,
    assistantText,
    richBlocks,
    tools: Array.from(toolsMap.values()),
    dropped: Boolean(turn.dropped),
  };
}

/**
 * Copy for the empty transcript. Until the first state arrives the chat is not
 * ready, so say whether it is still connecting or has failed to connect.
 */
export function emptyStateCopy(
  connected: boolean,
  notice: string,
): { title: string; description: string } {
  if (connected) {
    return {
      title: "Ready to chat",
      description: "Send a prompt, attach context, or inspect tool approvals.",
    };
  }
  if (notice) {
    return { title: "Chat unavailable", description: notice };
  }
  return { title: "Connecting…", description: "Waiting for the chat session." };
}

export function canSendPrompt(params: {
  state: ChatState | null;
  text: string;
  attachmentsCount: number;
  writing: boolean;
  awaitingSend: boolean;
  readingAttachments: number;
  uncertain: boolean;
}): boolean {
  const {
    state,
    text,
    attachmentsCount,
    writing,
    awaitingSend,
    readingAttachments,
    uncertain,
  } = params;
  if (!state || writing || awaitingSend || readingAttachments > 0 || uncertain) {
    return false;
  }
  if (state.blocked || state.pending !== null || state.turn?.active) {
    return false;
  }
  return Boolean(text.trim() || attachmentsCount > 0);
}

export function canStopTurn(params: {
  state: ChatState | null;
  writing: boolean;
  uncertain: boolean;
}): boolean {
  const { state, writing, uncertain } = params;
  return Boolean(
    state?.turn?.active && !writing && !uncertain && !state.turn.stopping,
  );
}
