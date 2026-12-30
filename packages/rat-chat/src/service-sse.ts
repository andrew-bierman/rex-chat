import { canPushSnapshot, securityHeaders } from "./http";
import type { HostEventLog } from "./host-event-log";
import type { HostResyncEvent, SessionSummary } from "./service-types";
import type { ChatStateSnapshot } from "./server";
import { stateSignature, type SessionController } from "./session-controller";
import { createStateDeltaEncoder } from "./state-delta";

const TEXT_ENCODER = new TextEncoder();
const KEEPALIVE_BYTES = TEXT_ENCODER.encode(": keepalive\n\n");
const CONNECTED_BYTES = TEXT_ENCODER.encode(": connected\n\n");

export interface HostSseDeps {
  req: Request;
  log: HostEventLog;
  /** The full list, for a client whose missed events are no longer held. */
  listSessions: () => Promise<SessionSummary[]>;
  currentToken: () => string;
  keepaliveMs: number;
}

export function serveHostEvents(deps: HostSseDeps): Response {
  const { req, log, listSessions, currentToken, keepaliveMs } = deps;
  let closed = false;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let unsubscribe: (() => void) | null = null;
  let flush = () => {};
  const streamToken = currentToken();

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (keepaliveTimer) clearInterval(keepaliveTimer);
    unsubscribe?.();
    unsubscribe = null;
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const close = () => {
        cleanup();
        try {
          controller.close();
        } catch {
          // ignore
        }
      };
      const pushBytes = (bytes: Uint8Array) => {
        try {
          controller.enqueue(bytes);
        } catch {
          cleanup();
        }
      };
      const push = (text: string) => pushBytes(TEXT_ENCODER.encode(text));

      const lastEventId = req.headers.get("last-event-id");
      // Position -1 precedes every event, so an id we cannot place resyncs.
      let position = lastEventId ? (log.parseId(lastEventId) ?? -1) : log.head;
      let resyncing = false;

      const resync = async () => {
        resyncing = true;
        // Events raised while listing may repeat what the list already shows.
        // Repeating is harmless; skipping one could lose a permission request.
        const head = log.head;
        let sessions: SessionSummary[];
        try {
          sessions = await listSessions();
        } catch {
          close();
          return;
        }
        resyncing = false;
        if (closed) return;
        position = head;
        const event: HostResyncEvent = { type: "resync", sessions };
        push(`id: ${log.id(head)}\nevent: resync\ndata: ${JSON.stringify(event)}\n\n`);
        flush();
      };

      flush = () => {
        // A full queue is not a lost event: `pull` flushes again once it drains.
        if (closed || resyncing || !canPushSnapshot(controller)) return;
        const missed = log.since(position);
        if (missed === null) {
          void resync();
          return;
        }
        if (missed.length === 0) return;
        position = missed[missed.length - 1].seq;
        push(missed.map((entry) => entry.frame).join(""));
      };

      unsubscribe = log.subscribe(() => flush());
      req.signal.addEventListener("abort", cleanup);

      // Open the stream at once. A new client also learns where it starts, so
      // it can resume even if it is cut off before the first event.
      if (lastEventId) {
        pushBytes(CONNECTED_BYTES);
      } else {
        push(`id: ${log.id(position)}\n: connected\n\n`);
      }

      keepaliveTimer = setInterval(() => {
        if (closed) return;
        if (currentToken() !== streamToken) {
          close();
          return;
        }
        pushBytes(KEEPALIVE_BYTES);
      }, keepaliveMs);
      flush();
    },
    pull() {
      flush();
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: securityHeaders({
      "Content-Type": "text/event-stream; charset=utf-8",
      Connection: "keep-alive",
    }),
  });
}

export interface SessionSseDeps {
  req: Request;
  ctrl: SessionController;
  controllers: Map<string, SessionController>;
  currentToken: () => string;
  keepaliveMs: number;
  activePollMs: number;
  idlePollMs: number;
  /** Send each state relative to the one before instead of in full. */
  delta?: boolean;
}

export function serveSessionEvents(deps: SessionSseDeps): Response {
  const { req, ctrl, controllers, currentToken, keepaliveMs, activePollMs, idlePollMs } = deps;
  let closed = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let wakeResolve: (() => void) | null = null;
  let unsubscribe: (() => void) | null = null;
  const streamToken = currentToken();

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (pollTimer) clearTimeout(pollTimer);
    if (keepaliveTimer) clearInterval(keepaliveTimer);
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
    if (wakeResolve) {
      wakeResolve();
      wakeResolve = null;
    }
  };

  const onNotify = () => {
    if (wakeResolve) {
      wakeResolve();
      wakeResolve = null;
    }
  };

  unsubscribe = ctrl.subscribe(onNotify);
  req.signal.addEventListener("abort", cleanup);

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let lastSig = "";
      const encodeDelta = deps.delta ? createStateDeltaEncoder(req.headers.get("last-event-id")) : null;
      const formatFrame = (snap: ChatStateSnapshot): string => {
        if (!encodeDelta) return `event: state\ndata: ${JSON.stringify(snap)}\n\n`;
        const { id, delta } = encodeDelta(snap);
        return `id: ${id}\nevent: delta\ndata: ${JSON.stringify(delta)}\n\n`;
      };

      const pushSnapshot = () => {
        if (closed || !canPushSnapshot(controller)) return;
        const snap = ctrl.snapshot();
        const sig = stateSignature(snap);
        if (sig !== lastSig) {
          lastSig = sig;
          try {
            controller.enqueue(TEXT_ENCODER.encode(formatFrame(snap)));
          } catch {
            cleanup();
          }
        }
      };

      keepaliveTimer = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(KEEPALIVE_BYTES);
        } catch {
          cleanup();
        }
      }, keepaliveMs);

      const loop = async () => {
        while (!closed) {
          try {
            await ctrl.sync();
          } catch {
            // Keep the stream alive. A lost owner changes the state too, so
            // the client still needs the snapshot below.
          }
          pushSnapshot();
          // The session was removed, or its token was rotated away.
          if (controllers.get(ctrl.id) !== ctrl || currentToken() !== streamToken) {
            cleanup();
            try {
              controller.close();
            } catch {
              // ignore
            }
            break;
          }
          if (closed) break;
          const snap = ctrl.snapshot();
          const delay = snap.turn?.active || snap.pending !== null ? activePollMs : idlePollMs;
          await new Promise<void>((resolve) => {
            wakeResolve = resolve;
            pollTimer = setTimeout(() => {
              wakeResolve = null;
              resolve();
            }, delay);
          });
          if (pollTimer) {
            clearTimeout(pollTimer);
            pollTimer = null;
          }
        }
      };

      void loop().catch(() => {
        cleanup();
        try {
          controller.close();
        } catch {
          // ignore
        }
      });
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: securityHeaders({
      "Content-Type": "text/event-stream; charset=utf-8",
      Connection: "keep-alive",
    }),
  });
}
