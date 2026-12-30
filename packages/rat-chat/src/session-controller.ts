import path from "node:path";
import { readLaunchCwd, toOwnerAttachments } from "./attachments";
import { OwnerClient, OwnerError, type DiscoverResult, type ReplayTurn, type TurnSnapshot } from "./owner";
import type { ChatStateSnapshot, OfferItem } from "./server";
import type { HostSseEvent, SessionLocation, SessionSummary } from "./service-types";
import { LiveTurnReader } from "./live-turn";

export const PERMISSION_LABELS: Record<string, string> = {
  allow_once: "Allow once",
  allow_always: "Always allow",
  reject_once: "Reject once",
  reject_always: "Always reject",
};

/**
 * Owner errors that are raised before the prompt is journaled or dispatched.
 * The prompt certainly did not reach the agent, so the send is "rejected" and
 * the composer stays usable. Any other failure is treated as unconfirmed.
 */
export const PRE_SEND_ERRORS = new Set([
  "Invalid ACP attachment",
  "Invalid ACP prompt",
  "Agent does not support embedded file context",
  "Agent does not support prompt images",
  "Rat owner is busy",
  "Request exceeds 2 MiB",
  "Too many Rat clients",
  "Request timed out",
  "The agent stopped and its session could not be restored",
  "The prompt could not be saved, so it was not sent",
]);

/** Largest prompt text the owner accepts, in UTF-8 bytes. */
export const MAX_PROMPT_BYTES = 64 * 1024;

/**
 * Limit for reading earlier turns while one is running. An owner started
 * before an upgrade does not answer until that turn ends.
 */
export const EARLY_HISTORY_TIMEOUT_MS = 1_000;

export const DISCONNECTED_STATUS = "Owner disconnected. Reopen the chat to resume.";

/** Why the owner would refuse this text, or null. Checked before anything is marked pending. */
export function promptTextError(text: unknown): string | null {
  // A lone surrogate has no UTF-8 form; the owner cannot decode the request.
  if (typeof text !== "string" || text.includes("\0") || !text.isWellFormed()) {
    return "Invalid message text.";
  }
  // Each UTF-16 code unit encodes to at most 3 UTF-8 bytes; only scan for exact
  // UTF-8 byte length when the upper bound can exceed MAX_PROMPT_BYTES.
  if (text.length * 3 > MAX_PROMPT_BYTES && Buffer.byteLength(text, "utf8") > MAX_PROMPT_BYTES) {
    return "Message is too long. Send at most 64 KiB of text, or attach a file.";
  }
  return null;
}

/** The status for a submit that certainly never reached the owner, or null when it might have. */
export function undeliveredReason(err: unknown): string | null {
  if (!(err instanceof OwnerError)) return null;
  if (err.code === "limit") return "Message and attachments are too large to send.";
  if (err.gone) return DISCONNECTED_STATUS;
  return null;
}

/** An exited owner cannot finish its turn, so the turn must not keep showing as running. */
export function endDisconnectedTurn(turn: TurnSnapshot | null): TurnSnapshot | null {
  if (!turn?.active) return turn;
  return { ...turn, active: false, stopping: false, permissions: [], error: "Owner disconnected" };
}

export const ACTION_UNCONFIRMED_STATUS = "Action unconfirmed. Wait for the owner update.";

/** Statuses that describe a running turn and mean nothing once it has ended. */
const RUNNING_STATUSES = new Set(["Working…", "Permission response queued", "Stop requested", ACTION_UNCONFIRMED_STATUS]);

/**
 * The status to show for this turn. A send reports its own outcome, but a turn
 * another client started ends without one, so its last status must not stay.
 */
export function settledStatus(status: string, turn: TurnSnapshot | null): string {
  if (turn?.active || !RUNNING_STATUSES.has(status)) return status;
  return turn?.stop_reason === "cancelled" ? "Stopped" : "Turn complete";
}

export function buildOffers(turn: TurnSnapshot | null): OfferItem[] {
  if (!turn || !turn.active || turn.stopping) return [];
  const offers: OfferItem[] = [];
  for (const perm of turn.permissions ?? []) {
    const title = perm.tool_call?.title ?? "Tool permission";
    for (const opt of perm.options ?? []) {
      const label = PERMISSION_LABELS[opt.kind] ?? opt.name ?? opt.kind;
      offers.push({
        turn_id: turn.id,
        permission_id: perm.permission_id,
        option_id: opt.optionId,
        label,
        kind: opt.kind,
        title,
      });
    }
  }
  return offers;
}

export function stateSignature(snap: ChatStateSnapshot): string {
  const turnKey = snap.turn
    ? `${snap.turn.id}:${snap.turn.active}:${snap.turn.stopping}:${snap.turn.cursor}:${snap.turn.stop_reason ?? ""}:${snap.turn.error ?? ""}:${snap.turn.events?.length ?? 0}`
    : "null";
  let offerKey = "";
  const offers = snap.offers;
  for (let i = 0; i < offers.length; i += 1) {
    const o = offers[i]!;
    if (i > 0) offerKey += ",";
    offerKey += `${o.turn_id}:${o.permission_id}:${o.option_id}`;
  }
  return `${snap.revision}|${snap.status}|${snap.blocked}|${snap.pending ?? ""}|${snap.pending_files}|${snap.submission ?? ""}|${snap.history.length}|${turnKey}|${offerKey}`;
}

export type DeltaTurnSnapshot = Omit<TurnSnapshot, "events"> & {
  events: TurnSnapshot["events"] | null;
};

export interface ChatStateDeltaSnapshot extends Omit<ChatStateSnapshot, "turn"> {
  history_from: number;
  turn: DeltaTurnSnapshot | null;
}

/**
 * Formats a sequence of ChatStateSnapshots into incremental SSE payloads:
 * - First frame sends full history (`history_from: 0`) and full turn events.
 * - Subsequent frames send only newly appended history turns (`history_from: prevLen`),
 *   and elide `turn.events` (`null`) when `(turn.id, turn.cursor, turn.events?.length)` is unchanged.
 */
export function createChatStateDeltaFormatter(): (snap: ChatStateSnapshot) => ChatStateDeltaSnapshot {
  let initialized = false;
  let sentHistoryLen = 0;
  let sentTurnKey: string | null = null;

  return (snap: ChatStateSnapshot): ChatStateDeltaSnapshot => {
    if (!initialized) {
      initialized = true;
      sentHistoryLen = snap.history.length;
      sentTurnKey = snap.turn
        ? `${snap.turn.id}:${snap.turn.cursor}:${snap.turn.events?.length ?? 0}`
        : null;
      return {
        ...snap,
        history_from: 0,
      };
    }

    const historyFrom = snap.history.length >= sentHistoryLen ? sentHistoryLen : 0;
    const deltaHistory = historyFrom === snap.history.length ? [] : snap.history.slice(historyFrom);
    sentHistoryLen = snap.history.length;

    const nextTurnKey = snap.turn
      ? `${snap.turn.id}:${snap.turn.cursor}:${snap.turn.events?.length ?? 0}`
      : null;

    let deltaTurn: DeltaTurnSnapshot | null = snap.turn;
    if (snap.turn && nextTurnKey !== null && nextTurnKey === sentTurnKey) {
      deltaTurn = { ...snap.turn, events: null };
    }
    sentTurnKey = nextTurnKey;

    return {
      ...snap,
      history: deltaHistory,
      history_from: historyFrom,
      turn: deltaTurn,
    };
  };
}

const UNICODE_WS_RE = /\s/;

function isWhitespaceCode(code: number): boolean {
  if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) return true;
  if (code < 0x80) return false;
  return UNICODE_WS_RE.test(String.fromCharCode(code));
}

function stripTrailingHighSurrogate(prefix: string): string {
  if (prefix.length === 0) return prefix;
  const last = prefix.charCodeAt(prefix.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? prefix.slice(0, -1) : prefix;
}

export function truncatePreview(text: string, maxLen = 120): string {
  if (maxLen < 2) {
    const compact = text.replace(/\s+/g, " ").trim();
    if (compact.length <= maxLen) return compact;
    return compact.slice(0, maxLen - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
  }

  let out = "";
  let pendingSpace = false;
  const len = text.length;
  let i = 0;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (isWhitespaceCode(code)) {
      if (out.length > 0) pendingSpace = true;
      i += 1;
      continue;
    }
    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
      if (out.length > maxLen) {
        return `${stripTrailingHighSurrogate(out.slice(0, maxLen - 1))}…`;
      }
    }
    const runStart = i;
    i += 1;
    const scanLimit = Math.min(len, runStart + (maxLen + 1 - out.length));
    while (i < scanLimit && !isWhitespaceCode(text.charCodeAt(i))) {
      i += 1;
    }
    out += text.slice(runStart, i);
    if (out.length > maxLen) {
      return `${stripTrailingHighSurrogate(out.slice(0, maxLen - 1))}…`;
    }
  }
  return out;
}

function previewFromTurnEvents(events: TurnSnapshot["events"], maxLen = 120): string {
  let out = "";
  let pendingSpace = false;
  for (let e = 0; e < events.length; e += 1) {
    const event = events[e]!;
    if (event.kind !== "assistant_text" || typeof event.text !== "string") continue;
    const text = event.text;
    const len = text.length;
    let i = 0;
    while (i < len) {
      const code = text.charCodeAt(i);
      if (isWhitespaceCode(code)) {
        if (out.length > 0) pendingSpace = true;
        i += 1;
        continue;
      }
      if (pendingSpace) {
        out += " ";
        pendingSpace = false;
        if (out.length > maxLen) {
          return `${stripTrailingHighSurrogate(out.slice(0, maxLen - 1))}…`;
        }
      }
      const runStart = i;
      i += 1;
      const scanLimit = Math.min(len, runStart + (maxLen + 1 - out.length));
      while (i < scanLimit && !isWhitespaceCode(text.charCodeAt(i))) {
        i += 1;
      }
      out += text.slice(runStart, i);
      if (out.length > maxLen) {
        return `${stripTrailingHighSurrogate(out.slice(0, maxLen - 1))}…`;
      }
    }
  }
  return out;
}

export function extractPreview(history: ReplayTurn[], turn: TurnSnapshot | null, pending: string | null): string {
  if (pending) {
    const preview = truncatePreview(pending);
    if (preview.length > 0) return preview;
  }
  if (turn && Array.isArray(turn.events) && turn.events.length > 0) {
    const preview = previewFromTurnEvents(turn.events);
    if (preview.length > 0) return preview;
  }
  if (history.length > 0) {
    const last = history[history.length - 1];
    if (last?.reply) {
      const replyPreview = truncatePreview(last.reply);
      if (replyPreview.length > 0) return replyPreview;
    }
    if (last?.prompt) {
      const promptPreview = truncatePreview(last.prompt);
      if (promptPreview.length > 0) return promptPreview;
    }
  }
  return "";
}

export interface SessionActionResult {
  status: number;
  body: unknown;
}

export interface SessionController {
  readonly id: string;
  readonly name: string;
  readonly cwd?: string;
  readonly active: boolean;
  sync(): Promise<void>;
  snapshot(): ChatStateSnapshot;
  summary(location: SessionLocation): SessionSummary;
  send(payload: Record<string, unknown>): Promise<SessionActionResult>;
  permission(payload: Record<string, unknown>): Promise<SessionActionResult>;
  stop(payload: Record<string, unknown>): Promise<SessionActionResult>;
  subscribe(fn: () => void): () => void;
  dispose(): void;
}

export interface OwnerSessionControllerOptions {
  id: string;
  name?: string;
  cwd?: string;
  owner: OwnerClient;
  hostLocation: SessionLocation;
  onHostEvent?: (event: HostSseEvent) => void;
}

export class OwnerSessionController implements SessionController {
  public readonly id: string;
  public readonly name: string;
  public readonly cwd?: string;
  private readonly owner: OwnerClient;
  private readonly liveTurn: LiveTurnReader;
  private readonly hostLocation: SessionLocation;
  private readonly onHostEvent?: (event: HostSseEvent) => void;

  private discovery: DiscoverResult = { acp_session_id: "" };
  private history: ReplayTurn[] = [];
  private historyCursor = 0;
  private turn: TurnSnapshot | null = null;
  private status = "Ready";
  private blocked = false;
  private pending: string | null = null;
  private pendingFiles = 0;
  private revision = 0;
  private submission: ChatStateSnapshot["submission"] = null;
  private replayNeeded = true;
  private historyLoaded = false;
  private earlyHistoryTurn: string | null = null;
  private lastActivityAt = new Date().toISOString();
  private activeFlag = true;
  private readonly controlsSent = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly notifiedPermissions = new Set<string>();
  private lastSummaryKey = "";
  private syncInFlight: Promise<void> | null = null;
  private disconnected = false;
  private launchCwd: string | undefined;

  constructor(options: OwnerSessionControllerOptions) {
    this.id = options.id;
    this.name = options.name ?? options.id;
    this.cwd = options.cwd;
    this.owner = options.owner;
    this.liveTurn = new LiveTurnReader(options.owner);
    this.hostLocation = options.hostLocation;
    this.onHostEvent = options.onHostEvent;
  }

  public get active(): boolean {
    return this.activeFlag;
  }

  public get rexLocation(): DiscoverResult["rex"] {
    return this.discovery.rex;
  }

  /**
   * Where the agent runs, for resolving relative file references. A bridge
   * session is opened without a `cwd`, so the owner's launch record supplies
   * it. Kept out of `cwd`, which is reported to clients.
   */
  private workingDirectory(): string | undefined {
    if (this.cwd !== undefined && path.isAbsolute(this.cwd)) return this.cwd;
    this.launchCwd ??= readLaunchCwd(this.owner.stateDir);
    return this.launchCwd;
  }

  private touch(): void {
    this.lastActivityAt = new Date().toISOString();
  }

  private notifyListeners(): void {
    for (const fn of this.listeners) {
      fn();
    }
    this.emitHostChanges();
  }

  private emitHostChanges(): void {
    if (!this.onHostEvent) return;
    const summary = this.summary(this.hostLocation);
    const key = `${summary.status}|${summary.blocked}|${summary.pending_permissions}|${summary.preview}|${summary.active}`;
    if (key !== this.lastSummaryKey) {
      this.lastSummaryKey = key;
      this.onHostEvent({ type: "session_updated", session: summary });
    }
    if (this.turn && this.turn.active && !this.turn.stopping) {
      for (const perm of this.turn.permissions ?? []) {
        const permKey = `${this.turn.id}:${perm.permission_id}`;
        if (!this.notifiedPermissions.has(permKey)) {
          this.notifiedPermissions.add(permKey);
          this.onHostEvent({
            type: "permission_requested",
            session: summary,
            permission: {
              turn_id: this.turn.id,
              permission_id: perm.permission_id,
              title: perm.tool_call?.title ?? "Tool permission",
            },
          });
        }
      }
    }
  }

  public async init(options: { timeoutMs?: number } = {}): Promise<void> {
    this.discovery = await this.owner.discover(options);
    this.activeFlag = true;
    await this.sync().catch(() => {});
    this.emitHostChanges();
  }

  public snapshot(): ChatStateSnapshot {
    return {
      session: this.discovery.acp_session_id ?? "",
      capabilities: this.discovery.prompt_capabilities ?? {},
      status: this.status,
      blocked: this.blocked,
      history: this.history,
      pending: this.pending,
      pending_files: this.pending !== null ? this.pendingFiles : 0,
      turn: this.turn,
      offers: buildOffers(this.turn),
      revision: this.revision,
      submission: this.submission,
    };
  }

  public summary(location: SessionLocation): SessionSummary {
    const rex = this.discovery.rex;
    return {
      id: this.id,
      name: this.name,
      ...(this.cwd ? { cwd: this.cwd } : {}),
      acp_session_id: this.discovery.acp_session_id ?? "",
      status: this.status,
      blocked: this.blocked,
      pending_permissions: this.turn && this.turn.active && !this.turn.stopping ? (this.turn.permissions?.length ?? 0) : 0,
      last_activity_at: this.lastActivityAt,
      preview: extractPreview(this.history, this.turn, this.pending),
      active: this.activeFlag,
      location: {
        endpoint: location.endpoint,
        host_id: location.host_id,
        ...(rex?.session_id ? { session_id: rex.session_id } : {}),
        ...(rex?.block_id ? { block_id: rex.block_id } : {}),
      },
    };
  }

  private async loadHistory(options: { timeoutMs?: number } = {}): Promise<void> {
    let more = true;
    while (more) {
      const replay = await this.owner.replay(this.historyCursor, options);
      const turns = Array.isArray(replay.turns) ? replay.turns : [];
      if (replay.cursor !== this.historyCursor + turns.length) {
        throw new OwnerError("Invalid replay cursor from owner.", "protocol");
      }
      if (turns.length > 0) {
        this.history = this.history.length === 0 ? turns.slice() : this.history.concat(turns);
        this.touch();
      }
      this.historyCursor = replay.cursor;
      more = Boolean(replay.more);
    }
    this.historyLoaded = true;
  }

  public async sync(): Promise<void> {
    if (this.syncInFlight) return this.syncInFlight;
    this.syncInFlight = (async () => {
      try {
        if (!this.discovery.acp_session_id || this.disconnected) {
          this.discovery = await this.owner.discover();
        }
        if (this.disconnected) {
          // A new owner process reopened the journal, which it only does when
          // no prompt is left unresolved. The old uncertainty is settled.
          this.disconnected = false;
          this.blocked = false;
          this.replayNeeded = true;
          this.status = "Ready";
        }
        const previous = this.turn;
        const nextTurn = await this.liveTurn.read();
        const beforeKey = previous ? `${previous.id}:${previous.active}:${previous.cursor}:${previous.permissions?.length ?? 0}` : "null";
        const afterKey = nextTurn ? `${nextTurn.id}:${nextTurn.active}:${nextTurn.cursor}:${nextTurn.permissions?.length ?? 0}` : "null";
        this.turn = nextTurn;
        this.activeFlag = true;

        if ((previous?.id ?? null) !== (nextTurn?.id ?? null) || (previous?.active ?? false) !== (nextTurn?.active ?? false)) {
          this.replayNeeded = true;
          if (nextTurn?.stop_reason === "cancelled") {
            this.status = "Stopped";
          } else if (this.status === "Stopped" && nextTurn && this.pending === null) {
            // Another client moved the session on since that stop.
            this.status = nextTurn.active ? "Working…" : "Turn complete";
          }
        }
        this.status = settledStatus(this.status, nextTurn);
        if (beforeKey !== afterKey) {
          this.touch();
        }

        if (this.replayNeeded && this.pending === null && !(this.turn && this.turn.active)) {
          await this.loadHistory();
          this.replayNeeded = false;
        } else if (this.turn?.active && !this.historyLoaded && this.earlyHistoryTurn !== this.turn.id) {
          // Opened while a turn is running, which can take an hour. Show the
          // earlier turns now; try once per turn, and never fail the sync.
          this.earlyHistoryTurn = this.turn.id;
          await this.loadHistory({ timeoutMs: EARLY_HISTORY_TIMEOUT_MS }).catch(() => {});
        }
        this.emitHostChanges();
      } catch (err) {
        if (err instanceof OwnerError && err.code === "transport") {
          this.activeFlag = false;
          if (err.gone && !this.disconnected) {
            this.disconnected = true;
            this.turn = endDisconnectedTurn(this.turn);
            this.status = DISCONNECTED_STATUS;
          }
          this.emitHostChanges();
        }
        throw err;
      } finally {
        this.syncInFlight = null;
      }
    })();
    return this.syncInFlight;
  }

  public async send(
    payload: Record<string, unknown>,
    options: { requireRevision?: boolean } = {},
  ): Promise<SessionActionResult> {
    const revisionInvalid =
      typeof payload.revision !== "number" ||
      !Number.isInteger(payload.revision) ||
      payload.revision !== this.revision;
    if ((options.requireRevision || payload.revision !== undefined) && revisionInvalid) {
      return { status: 409, body: { error: "The view changed. Check the chat before trying again." } };
    }

    const text = payload.text;
    const attachments = payload.attachments;
    const textError = promptTextError(text);
    if (typeof text !== "string" || textError !== null) {
      return { status: 400, body: { error: textError } };
    }
    if (attachments !== undefined && !Array.isArray(attachments)) {
      return { status: 400, body: { error: "Attachments must be an array." } };
    }
    const attachmentList = attachments ?? [];
    if (attachmentList.length > 8) {
      return { status: 400, body: { error: "Attach at most 8 items." } };
    }
    const converted = toOwnerAttachments(
      attachmentList,
      attachmentList.length > 0 ? { baseDir: this.workingDirectory() } : {},
    );
    if (!converted.ok) {
      return { status: 400, body: { error: converted.error } };
    }
    if (text.trim().length === 0 && attachmentList.length === 0) {
      return { status: 400, body: { error: "Enter a message or attach a file." } };
    }

    try {
      await this.sync();
    } catch {
      return { status: 503, body: { error: "Owner unavailable." } };
    }

    if (this.blocked || this.pending !== null || (this.turn && this.turn.active)) {
      return { status: 409, body: { error: "The owner is busy or the previous send is unconfirmed." } };
    }

    this.pending = text;
    this.pendingFiles = attachmentList.length;
    this.submission = null;
    this.status = "Sending…";
    this.revision += 1;
    this.touch();
    this.notifyListeners();

    void this.owner
      .submit(text, converted.attachments.length > 0 ? converted.attachments : undefined)
      .then(
        async (envelope) => {
          this.pending = null;
          this.pendingFiles = 0;
          this.replayNeeded = true;
          if (envelope.result && typeof envelope.result.cursor === "number") {
            this.submission = "complete";
            this.status = "Turn complete";
          } else if (envelope.error === "ACP turn cancelled") {
            this.submission = "stopped";
            this.status = "Stopped";
          } else if (typeof envelope.error === "string" && PRE_SEND_ERRORS.has(envelope.error)) {
            this.submission = "rejected";
            this.status = envelope.error;
          } else {
            this.submission = "uncertain";
            this.blocked = true;
            this.status = "Send unconfirmed. Check replay before reopening to send.";
          }
          this.revision += 1;
          this.touch();
          await this.sync().catch(() => {});
          this.notifyListeners();
        },
        async (err: unknown) => {
          const undelivered = undeliveredReason(err);
          this.pending = null;
          this.pendingFiles = 0;
          this.replayNeeded = true;
          this.submission = undelivered !== null ? "rejected" : "uncertain";
          this.blocked = undelivered === null;
          this.status = undelivered ?? "Send unconfirmed. Check replay before reopening to send.";
          this.revision += 1;
          this.touch();
          await this.sync().catch(() => {});
          this.notifyListeners();
        },
      );

    return { status: 202, body: this.snapshot() };
  }

  public async permission(payload: Record<string, unknown>): Promise<SessionActionResult> {
    if (typeof payload.revision !== "number" || !Number.isInteger(payload.revision) || payload.revision !== this.revision) {
      return { status: 409, body: { error: "The view changed. Check the chat before trying again." } };
    }

    const turnId = payload.turn_id;
    const permissionId = payload.permission_id;
    const optionId = payload.option_id;
    if (
      typeof turnId !== "string" ||
      typeof permissionId !== "number" ||
      !Number.isInteger(permissionId) ||
      typeof optionId !== "string"
    ) {
      return { status: 400, body: { error: "Invalid permission payload." } };
    }

    try {
      await this.sync();
    } catch {
      return { status: 503, body: { error: "Owner unavailable." } };
    }

    if (!this.turn || !this.turn.active || this.turn.stopping || this.turn.id !== turnId) {
      return { status: 409, body: { error: "That turn is no longer active." } };
    }

    const offers = buildOffers(this.turn);
    const validOffer = offers.find(
      (o) => o.turn_id === turnId && o.permission_id === permissionId && o.option_id === optionId,
    );
    if (!validOffer) {
      return { status: 409, body: { error: "That permission option is no longer offered." } };
    }

    const controlKey = `${turnId}:${permissionId}`;
    if (this.controlsSent.has(controlKey)) {
      return { status: 409, body: { error: "That action was already attempted." } };
    }
    this.controlsSent.add(controlKey);

    try {
      const envelope = await this.owner.selectPermission(turnId, permissionId, optionId);
      if (envelope.result?.queued) {
        this.status = "Permission response queued";
      } else {
        this.controlsSent.delete(controlKey);
        this.status = ACTION_UNCONFIRMED_STATUS;
      }
    } catch {
      // Retrying is safe: the owner drops a permission once it is answered and
      // refuses a second stop.
      this.controlsSent.delete(controlKey);
      this.status = ACTION_UNCONFIRMED_STATUS;
    }
    // Report the turn as the owner now sees it, without the answered offer.
    await this.sync().catch(() => {});
    this.revision += 1;
    this.touch();
    this.notifyListeners();
    return { status: 202, body: this.snapshot() };
  }

  public async stop(payload: Record<string, unknown>): Promise<SessionActionResult> {
    if (typeof payload.revision !== "number" || !Number.isInteger(payload.revision) || payload.revision !== this.revision) {
      return { status: 409, body: { error: "The view changed. Check the chat before trying again." } };
    }

    const turnId = payload.turn_id;
    if (typeof turnId !== "string" || !turnId) {
      return { status: 400, body: { error: "Invalid turn_id." } };
    }

    try {
      await this.sync();
    } catch {
      return { status: 503, body: { error: "Owner unavailable." } };
    }

    if (!this.turn || !this.turn.active || this.turn.stopping || this.turn.id !== turnId) {
      return { status: 409, body: { error: "That turn is no longer active." } };
    }

    const controlKey = `${turnId}:stop`;
    if (this.controlsSent.has(controlKey)) {
      return { status: 409, body: { error: "That action was already attempted." } };
    }
    this.controlsSent.add(controlKey);

    try {
      const envelope = await this.owner.stop(turnId);
      if (envelope.result?.queued) {
        this.status = "Stop requested";
      } else {
        this.controlsSent.delete(controlKey);
        this.status = ACTION_UNCONFIRMED_STATUS;
      }
    } catch {
      // Retrying is safe: the owner drops a permission once it is answered and
      // refuses a second stop.
      this.controlsSent.delete(controlKey);
      this.status = ACTION_UNCONFIRMED_STATUS;
    }
    // Report the turn as the owner now sees it, without the answered offer.
    await this.sync().catch(() => {});
    this.revision += 1;
    this.touch();
    this.notifyListeners();
    return { status: 202, body: this.snapshot() };
  }

  public subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  public dispose(): void {
    this.listeners.clear();
  }
}
