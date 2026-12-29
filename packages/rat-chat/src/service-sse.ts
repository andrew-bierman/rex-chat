import { canPushSnapshot, securityHeaders } from "./http";
import type { HostSseEvent } from "./service-types";
import { stateSignature, type SessionController } from "./session-controller";

export interface HostSseDeps {
  req: Request;
  hostSseListeners: Set<(event: HostSseEvent) => void>;
  currentToken: () => string;
  keepaliveMs: number;
}

export function serveHostEvents(deps: HostSseDeps): Response {
  const { req, hostSseListeners, currentToken, keepaliveMs } = deps;
  let closed = false;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let listener: ((event: HostSseEvent) => void) | null = null;
  const encoder = new TextEncoder();
  const streamToken = currentToken();

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (keepaliveTimer) clearInterval(keepaliveTimer);
    if (listener) {
      hostSseListeners.delete(listener);
      listener = null;
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      listener = (event: HostSseEvent) => {
        if (closed || !canPushSnapshot(controller)) return;
        try {
          controller.enqueue(
            encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
          );
        } catch {
          cleanup();
        }
      };

      hostSseListeners.add(listener);
      req.signal.addEventListener("abort", cleanup);

      // Initial hello comment so HTTP headers + stream open immediately
      controller.enqueue(encoder.encode(": connected\n\n"));

      keepaliveTimer = setInterval(() => {
        if (closed) return;
        try {
          if (currentToken() !== streamToken) {
            cleanup();
            try {
              controller.close();
            } catch {
              // ignore
            }
            return;
          }
          controller.enqueue(encoder.encode(": keepalive\n\n"));
        } catch {
          cleanup();
        }
      }, keepaliveMs);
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

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let lastSig = "";

      const pushSnapshot = () => {
        if (closed || !canPushSnapshot(controller)) return;
        const snap = ctrl.snapshot();
        const sig = stateSignature(snap);
        if (sig !== lastSig) {
          lastSig = sig;
          try {
            controller.enqueue(encoder.encode(`event: state\ndata: ${JSON.stringify(snap)}\n\n`));
          } catch {
            cleanup();
          }
        }
      };

      keepaliveTimer = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(": keepalive\n\n"));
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
