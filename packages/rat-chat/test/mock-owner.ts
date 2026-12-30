import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { DiscoverResult, ReplayTurn, TurnSnapshot } from "../src/owner";

export interface RecordedCall {
  op: string;
  [key: string]: unknown;
}

export interface MockOwnerController {
  stateDir: string;
  socketPath: string;
  calls: RecordedCall[];
  setTurn(turn: TurnSnapshot | null): void;
  addHistory(turn: ReplayTurn): void;
  /** Makes permission and stop calls fail with this error until cleared. */
  setControlError(error: string | null): void;
  /** Leaves replay calls unanswered, like an owner that is busy with a turn. */
  setReplayHangs(hangs: boolean): void;
  resolveSubmit(result: { result?: { cursor: number }; error?: string }): void;
  close(): Promise<void>;
}

// The real owner decodes attachments as a tagged enum with deny_unknown_fields
// (rust/rat-core/src/wire/content.rs). Mirror that here so a bridge that sends
// any other shape fails the same way it would against the real owner.
const OWNER_ATTACHMENT_FIELDS: Record<string, string[]> = {
  resource_link: ["name", "size", "type", "uri"],
  resource: ["text", "type", "uri"],
  image: ["data", "mimeType", "type"],
};

function attachmentShapeError(attachments: unknown): string | null {
  if (attachments === undefined) return null;
  if (!Array.isArray(attachments)) return "invalid type: expected a sequence";
  for (const item of attachments) {
    const record = (item ?? {}) as Record<string, unknown>;
    const fields = OWNER_ATTACHMENT_FIELDS[String(record.type)];
    if (!fields) {
      return `unknown variant \`${String(record.type)}\`, expected one of \`resource_link\`, \`resource\`, \`image\``;
    }
    const keys = Object.keys(record).sort();
    if (keys.join(",") !== fields.join(",")) {
      return `unknown or missing field in ${String(record.type)} attachment`;
    }
  }
  return null;
}

/** Answers `events` as the real owner does. See `snapshot_json` in rust/rat-core/src/wire/interaction.rs. */
export function liveTurnReply(turn: TurnSnapshot | null, turnId: unknown, asked: unknown): Record<string, unknown> {
  const cursor = typeof asked === "number" ? asked : 0;
  if (turnId === undefined ? cursor !== 0 : turnId !== turn?.id) return { error: "Unknown live turn" };
  if (!turn) return { result: { turn: null } };
  if (cursor > turn.cursor) return { error: "Cursor beyond the live turn" };
  // Each event is one step of the cursor; older ones are no longer queued.
  const oldest = turn.cursor - turn.events.length;
  const behind = cursor > 0 && cursor < oldest;
  const events = turn.events.slice(Math.max(0, cursor - oldest));
  return { result: { turn: { ...turn, dropped: turn.dropped || behind, events } } };
}

/** Polls until `predicate` returns a truthy value, instead of sleeping a fixed time. */
export async function waitFor<T>(
  predicate: () => T | Promise<T>,
  timeoutMs = 3_000,
  label = "condition",
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value as NonNullable<T>;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export function makeTempStateDir(prefix = "rc"): string {
  const base = process.env.TMPDIR || path.join(os.homedir(), ".cache", "rat-pixel", "tmp");
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, `${prefix}-`));
}

export async function startMockOwner(
  initialDiscovery: Partial<DiscoverResult> = {},
): Promise<MockOwnerController> {
  const stateDir = makeTempStateDir("rc");
  const socketPath = path.join(stateDir, "sock");
  const calls: RecordedCall[] = [];
  const history: ReplayTurn[] = [];
  let currentTurn: TurnSnapshot | null = null;
  let controlError: string | null = null;
  let replayHangs = false;
  const hung = new Set<net.Socket>();
  let pendingSubmitResolve: ((res: { result?: { cursor: number }; error?: string }) => void) | null =
    null;

  const discovery: DiscoverResult = {
    protocol_version: 1,
    rex: { host: "local", session_id: "sess-1", block_id: "blk-1" },
    acp_session_id: "acp-test-123",
    prompt_capabilities: { image: true, embeddedContext: true, resourceLink: true },
    ...initialDiscovery,
  };

  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    const chunks: Buffer[] = [];
    // A client that gives up (timeout, teardown) closes its end first; a late
    // reply then fails with EPIPE, which must not surface as an unhandled error.
    socket.on("error", () => {});
    socket.on("data", (chunk) => chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
    socket.on("end", () => {
      let req: RecordedCall;
      try {
        req = JSON.parse(Buffer.concat(chunks).toString("utf8")) as RecordedCall;
      } catch {
        socket.end(JSON.stringify({ error: "Invalid JSON" }));
        return;
      }
      calls.push(req);

      if (req.op === "discover") {
        socket.end(JSON.stringify({ result: discovery }));
        return;
      }

      if (req.op === "replay") {
        if (replayHangs) {
          hung.add(socket);
          return;
        }
        const cursor = typeof req.cursor === "number" ? req.cursor : 0;
        const turns = history.slice(cursor);
        socket.end(
          JSON.stringify({
            result: {
              turns,
              cursor: history.length,
              more: false,
            },
          }),
        );
        return;
      }

      if (req.op === "events") {
        socket.end(JSON.stringify(liveTurnReply(currentTurn, req.turn_id, req.cursor)));
        return;
      }

      if (req.op === "submit") {
        const shapeError = attachmentShapeError(req.attachments);
        if (shapeError) {
          socket.end(JSON.stringify({ error: shapeError }));
          return;
        }
        pendingSubmitResolve = (res) => {
          if (!socket.destroyed) {
            socket.end(JSON.stringify(res));
          }
        };
        return;
      }

      if (req.op === "select_permission" || req.op === "stop") {
        socket.end(JSON.stringify(controlError ? { error: controlError } : { result: { queued: true } }));
        return;
      }

      socket.end(JSON.stringify({ error: `Unknown op: ${String(req.op)}` }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });

  return {
    stateDir,
    socketPath,
    calls,
    setTurn(turn) {
      currentTurn = turn;
    },
    addHistory(turn) {
      history.push(turn);
    },
    setControlError(error) {
      controlError = error;
    },
    setReplayHangs(hangs) {
      replayHangs = hangs;
    },
    resolveSubmit(res) {
      if (pendingSubmitResolve) {
        const fn = pendingSubmitResolve;
        pendingSubmitResolve = null;
        fn(res);
      }
    },
    async close() {
      if (pendingSubmitResolve) {
        pendingSubmitResolve({ error: "ACP turn cancelled" });
        pendingSubmitResolve = null;
      }
      for (const socket of hung) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(stateDir, { recursive: true, force: true });
    },
  };
}
