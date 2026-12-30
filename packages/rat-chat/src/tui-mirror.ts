import {
  BRIDGE_CSP_HEADER,
  createBridgeSseResponse,
  isBridgeApiAuthorized,
  jsonResponse as baseJsonResponse,
  parseRequestUrl,
  readJsonBody,
  securityHeaders as baseSecurityHeaders,
  serveBridgeAsset,
} from "./http";
import crypto from "node:crypto";
import { createAssetResolver } from "./assets";
import {
  parseTerminalCaptureToHistory,
  sanitizeMirrorText,
  stripAnsi,
  trimTrailingBlanks,
} from "./mirror-parser";
import {
  MIRROR_UNAVAILABLE_STATUS,
  RexTerminalMirrorTransport,
  type MirrorTranscript,
  type MirrorTransport,
  type RexTerminalMirrorOptions,
} from "./mirror-transport";
import type { ReplayTurn } from "./owner";
import type { BridgeServer, ChatStateSnapshot } from "./server";
import { stateSignature } from "./session-controller";

export {
  MIRROR_UNAVAILABLE_STATUS,
  parseTerminalCaptureToHistory,
  RexTerminalMirrorTransport,
  sanitizeMirrorText,
  stripAnsi,
  trimTrailingBlanks,
  type MirrorTranscript,
  type MirrorTransport,
  type RexTerminalMirrorOptions,
};

function securityHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return baseSecurityHeaders(extra, BRIDGE_CSP_HEADER);
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Response {
  return baseJsonResponse(status, body, extraHeaders, BRIDGE_CSP_HEADER);
}

export interface MirrorBridgeOptions {
  transport: MirrorTransport;
  port?: number;
  token?: string;
  webDistDir?: string;
  activePollMs?: number;
  idlePollMs?: number;
  keepaliveMs?: number;
  enterDelayMs?: number;
}

export async function startMirrorBridgeServer(options: MirrorBridgeOptions): Promise<BridgeServer> {
  const transport = options.transport;
  const token = options.token ?? crypto.randomBytes(32).toString("hex");
  const resolveAsset = createAssetResolver(options.webDistDir);
  const activePollMs = options.activePollMs ?? 350;
  const idlePollMs = options.idlePollMs ?? 900;
  const keepaliveMs = options.keepaliveMs ?? 15_000;
  const enterDelayMs = options.enterDelayMs ?? 60;

  let sessionLabel = "Live TUI Mirror";
  let history: ReplayTurn[] = [];
  let pending: string | null = null;
  let status = "Mirrored to live TUI";
  let revision = 0;
  let submission: ChatStateSnapshot["submission"] = null;
  let turnActive = false;
  let localSentBaselineCapture = "";
  let lastRawText = "";
  let hasLastRawText = false;
  let lastParsedCapture: ReturnType<typeof parseTerminalCaptureToHistory> | null = null;
  let cachedSnapshot: ChatStateSnapshot | null = null;
  let unavailable = false;
  // Counts sends and stops, so a capture taken before one is not read as its outcome.
  let inputs = 0;
  let stops = 0;
  // Typing a message takes several `rex` calls. They run one message at a time,
  // and a stop waits for them, so that neither lands in the middle of another.
  let typing: Promise<void> = Promise.resolve();
  const listeners = new Set<() => void>();

  function invalidateSnapshot(): void {
    cachedSnapshot = null;
  }

  function notifyListeners(): void {
    if (listeners.size === 0) return;
    if (listeners.size === 1) {
      listeners.values().next().value?.();
      return;
    }
    for (const fn of listeners) {
      fn();
    }
  }

  function snapshot(): ChatStateSnapshot {
    if (cachedSnapshot !== null) return cachedSnapshot;
    cachedSnapshot = {
      session: sessionLabel,
      capabilities: {},
      status,
      blocked: false,
      history,
      pending,
      pending_files: 0,
      turn: turnActive
        ? {
            id: "mirror",
            active: true,
            stopping: false,
            stop_reason: null,
            error: null,
            cursor: 0,
            dropped: false,
            events: [],
            permissions: [],
          }
        : null,
      offers: [],
      revision,
      submission,
    };
    return cachedSnapshot;
  }

  let syncInFlight: Promise<void> | null = null;
  async function syncFromTranscript(): Promise<void> {
    if (syncInFlight) return syncInFlight;
    syncInFlight = (async () => {
      try {
        const inputsBefore = inputs;
        const transcript = await transport.readTranscript();
        if (inputs !== inputsBefore) return;
        if (!transcript) {
          if (!unavailable) {
            unavailable = true;
            turnActive = false;
            status = MIRROR_UNAVAILABLE_STATUS;
            revision += 1;
            invalidateSnapshot();
          }
          return;
        }
        const nextSessionLabel = `${transcript.agent}: ${transcript.title}`;
        const rawUnchanged = hasLastRawText && transcript.rawText === lastRawText;
        const converted =
          rawUnchanged && lastParsedCapture !== null
            ? lastParsedCapture
            : parseTerminalCaptureToHistory(transcript.rawText);
        if (!rawUnchanged || lastParsedCapture === null) {
          lastParsedCapture = converted;
        }
        const busy = Boolean(transcript.busy);
        const nextTurnActive = busy || (pending !== null && transcript.rawText === localSentBaselineCapture);
        const changed =
          unavailable ||
          !rawUnchanged ||
          converted.history.length !== history.length ||
          converted.history[converted.history.length - 1]?.reply !== history[history.length - 1]?.reply ||
          nextTurnActive !== turnActive;
        const prevSessionLabel = sessionLabel;
        const prevStatus = status;
        const prevPending = pending;
        const prevSubmission = submission;
        const prevTurnActive = turnActive;

        sessionLabel = nextSessionLabel;
        unavailable = false;
        lastRawText = transcript.rawText;
        hasLastRawText = true;
        history = converted.history;
        turnActive = nextTurnActive;

        if (converted.trailingUserPrompt !== null) {
          pending = converted.trailingUserPrompt;
          turnActive = true;
          status = "Waiting for TUI reply…";
        } else if (pending !== null && transcript.rawText !== localSentBaselineCapture) {
          pending = null;
          localSentBaselineCapture = "";
          turnActive = busy;
          submission = "complete";
          status = busy ? "Working in live TUI…" : "Mirrored to live TUI";
        } else if (changed && pending === null) {
          status = busy ? "Working in live TUI…" : "Mirrored to live TUI";
        } else if (status === MIRROR_UNAVAILABLE_STATUS) {
          status = "Waiting for TUI reply…";
        }
        if (changed) {
          revision += 1;
        }
        if (
          changed ||
          sessionLabel !== prevSessionLabel ||
          status !== prevStatus ||
          pending !== prevPending ||
          submission !== prevSubmission ||
          turnActive !== prevTurnActive
        ) {
          invalidateSnapshot();
        }
      } finally {
        syncInFlight = null;
      }
    })();
    return syncInFlight;
  }

  await syncFromTranscript().catch(() => {});

  function isApiAuthorized(
    req: Request,
    url: URL,
    allowQueryToken: boolean,
  ): { ok: true } | { ok: false; status: 401 | 403; error: string } {
    return isBridgeApiAuthorized(req, url, token, allowQueryToken);
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ?? 0,
    idleTimeout: 255,
    // A chunked body has no Content-Length to check, so bound it where it is read.
    maxRequestBodySize: 128 * 1024,
    development: false,
    error: () => jsonResponse(500, { error: "Internal error." }),
    async fetch(req) {
      const url = parseRequestUrl(req);
      if (!url) return jsonResponse(400, { error: "Malformed request URL or Host header." });
      const pathname = url.pathname;

      if (pathname === "/api/state" && req.method === "GET") {
        const auth = isApiAuthorized(req, url, false);
        if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });
        await syncFromTranscript().catch(() => {});
        return jsonResponse(200, snapshot());
      }

      if (pathname === "/api/events" && req.method === "GET") {
        const auth = isApiAuthorized(req, url, true);
        if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });

        return createBridgeSseResponse(req, {
          keepaliveMs,
          sync: () => syncFromTranscript(),
          getSnapshot: snapshot,
          getSignature: stateSignature,
          getPollMs: () => (pending !== null ? activePollMs : idlePollMs),
          subscribe: (fn) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
        });
      }

      if (pathname === "/api/send" && req.method === "POST") {
        const auth = isApiAuthorized(req, url, false);
        if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });

        let payload: Record<string, unknown>;
        try {
          payload = await readJsonBody(req, 128 * 1024);
        } catch (err) {
          return jsonResponse(400, { error: err instanceof Error ? err.message : "Invalid JSON body." });
        }

        if (typeof payload.revision !== "number" || !Number.isInteger(payload.revision) || payload.revision !== revision) {
          return jsonResponse(409, { error: "The view changed. Check the chat before trying again." });
        }
        if (typeof payload.text !== "string" || payload.text.includes("\0") || !payload.text.isWellFormed()) {
          return jsonResponse(400, { error: "Invalid message text." });
        }
        const clean = sanitizeMirrorText(payload.text);
        if (clean.trim().length === 0) {
          return jsonResponse(400, { error: "Enter a message." });
        }
        if (pending !== null || turnActive) {
          return jsonResponse(409, { error: "The live TUI is busy or a previous send is still pending." });
        }

        inputs += 1;
        const stopsBefore = stops;
        localSentBaselineCapture = lastRawText;
        pending = clean;
        turnActive = true;
        submission = null;
        status = "Sent to live TUI…";
        revision += 1;
        invalidateSnapshot();
        notifyListeners();

        typing = typing.then(async () => {
          try {
            if (stops === stopsBefore) await transport.paste(clean);
            if (stops === stopsBefore && enterDelayMs > 0) {
              await new Promise((r) => setTimeout(r, enterDelayMs));
            }
            if (stops === stopsBefore) {
              await transport.pressEnter();
            } else {
              // Never submitted. The stop clears what was pasted.
              pending = null;
              turnActive = false;
              localSentBaselineCapture = "";
              submission = "stopped";
              status = "Stopped before sending";
              revision += 1;
              invalidateSnapshot();
            }
          } catch (err) {
            pending = null;
            turnActive = false;
            localSentBaselineCapture = "";
            submission = "rejected";
            status = err instanceof Error ? err.message : "Failed to send to TUI";
            revision += 1;
            invalidateSnapshot();
          }
          notifyListeners();
        });

        return jsonResponse(202, snapshot());
      }

      if (pathname === "/api/stop" && req.method === "POST") {
        const auth = isApiAuthorized(req, url, false);
        if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });
        try {
          stops += 1;
          await typing;
          await transport.sendInterrupt();
          inputs += 1;
          status = "Interrupt sent to live TUI";
          submission = "stopped";
          pending = null;
          turnActive = false;
          revision += 1;
          invalidateSnapshot();
          notifyListeners();
          return jsonResponse(202, snapshot());
        } catch (err) {
          return jsonResponse(502, {
            error: err instanceof Error ? err.message : "Failed to interrupt TUI.",
          });
        }
      }

      if (pathname === "/api/focus" && req.method === "POST") {
        const auth = isApiAuthorized(req, url, false);
        if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });
        try {
          await transport.focusTarget();
          return jsonResponse(200, { ok: true });
        } catch (err) {
          return jsonResponse(502, {
            error: err instanceof Error ? err.message : "Failed to focus TUI pane.",
          });
        }
      }

      if (pathname.startsWith("/api/")) {
        return jsonResponse(404, { error: "Not found." });
      }

      return serveBridgeAsset(req, pathname, url, token, resolveAsset);
    },
  });

  const port = server.port ?? 0;
  const origin = `http://127.0.0.1:${port}`;
  return {
    port,
    token,
    url: `${origin}/?token=${token}`,
    origin,
    stop(closeActiveConnections = true) {
      for (const fn of listeners) {
        fn();
      }
      server.stop(closeActiveConnections);
    },
  };
}
