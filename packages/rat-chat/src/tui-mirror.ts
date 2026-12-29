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
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAssetResolver } from "./assets";
import type { ReplayTurn } from "./owner";
import type { BridgeServer, ChatStateSnapshot } from "./server";
import { stateSignature } from "./session-controller";

export const MIRROR_UNAVAILABLE_STATUS = "Cannot read the TUI pane. It may be closed.";

export interface MirrorTranscript {
  title: string;
  agent: string;
  rawText: string;
  busy?: boolean;
}

export interface MirrorTransport {
  paste(text: string): Promise<void>;
  pressEnter(): Promise<void>;
  sendInterrupt(): Promise<void>;
  focusTarget(): Promise<void>;
  readTranscript(): Promise<MirrorTranscript | null>;
}

function buildMirrorPath(existingPath = process.env.PATH ?? ""): string {
  const home = os.homedir();
  const extraDirs = [
    path.join(home, ".local", "bin"),
    path.join(home, ".bun", "bin"),
    path.join(home, ".cargo", "bin"),
    path.join(home, ".opencode", "bin"),
    path.join(home, ".local", "share", "mise", "shims"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const dir of [...existingPath.split(path.delimiter), ...extraDirs]) {
    if (dir && !seen.has(dir)) {
      seen.add(dir);
      dirs.push(dir);
    }
  }
  return dirs.join(path.delimiter);
}

function resolveBinary(name: string, macAppFallbacks: string[] = []): string {
  const pathEnv = buildMirrorPath();
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      if (fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // keep looking
    }
  }
  for (const candidate of macAppFallbacks) {
    try {
      if (fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // keep looking
    }
  }
  return name;
}

function runProcess(
  bin: string,
  args: string[],
  stdinData?: string,
  timeoutMs = 5_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: [stdinData !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PATH: buildMirrorPath(),
      },
    });
    // Decode once at the end: a pipe chunk can stop inside a multibyte character.
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      reject(new Error(`${path.basename(bin)} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr.push(chunk);
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`${path.basename(bin)} ${args[0] ?? ""} failed (${code}): ${Buffer.concat(stderr).toString("utf8").trim()}`));
        return;
      }
      resolve(Buffer.concat(stdout).toString("utf8"));
    });
    if (stdinData !== undefined && child.stdin) {
      // A child that exits before reading its input raises EPIPE here. The
      // close handler already reports that failure.
      child.stdin.on("error", () => {});
      child.stdin.write(stdinData);
      child.stdin.end();
    }
  });
}

export interface RexTerminalMirrorOptions {
  sessionId: string;
  blockId: string;
  agent?: string;
  cwd?: string;
}

export class RexTerminalMirrorTransport implements MirrorTransport {
  private readonly sessionId: string;
  private readonly blockId: string;
  private readonly agent?: string;
  private cachedRexBin: string | null = null;

  constructor(options: RexTerminalMirrorOptions) {
    this.sessionId = options.sessionId;
    this.blockId = options.blockId;
    this.agent = options.agent;
  }

  private rexBin(): string {
    if (this.cachedRexBin) return this.cachedRexBin;
    const home = os.homedir();
    const fallbacks =
      process.platform === "darwin"
        ? [
            path.join(
              home,
              "Library",
              "Application Support",
              "com.superlogical.rex",
              "RexServer",
              "Versions",
              "Current",
              "Rex Server.app",
              "Contents",
              "MacOS",
              "rex",
            ),
          ]
        : [];
    const resolved = resolveBinary("rex", fallbacks);
    // Only cache an absolute resolved path so a late-installed binary can still be found.
    if (path.isAbsolute(resolved)) {
      this.cachedRexBin = resolved;
    }
    return resolved;
  }

  public async paste(text: string): Promise<void> {
    const body = JSON.stringify({
      session_id: this.sessionId,
      block_id: this.blockId,
      event: { type: "paste", payload: { text } },
    });
    await runProcess(this.rexBin(), ["api", "call", "--session", this.sessionId, "block.event", "-"], body);
  }

  public async pressEnter(): Promise<void> {
    await runProcess(this.rexBin(), ["send-key", "-s", this.sessionId, "-b", this.blockId, "enter"]);
  }

  public async sendInterrupt(): Promise<void> {
    await runProcess(this.rexBin(), ["send-key", "-s", this.sessionId, "-b", this.blockId, "ctrl+c"]);
  }

  public async focusTarget(): Promise<void> {
    const body = JSON.stringify({
      session_id: this.sessionId,
      block_id: this.blockId,
    });
    await runProcess(
      this.rexBin(),
      ["api", "call", "--session", this.sessionId, "session.focus_block", "-"],
      body,
    );
  }

  public async readTranscript(): Promise<MirrorTranscript | null> {
    const rex = this.rexBin();
    const titleBody = JSON.stringify({
      session_id: this.sessionId,
      block_id: this.blockId,
      flavor: "com.superlogical.terminal",
      method: "title",
      params: {},
    });
    const statusBody = JSON.stringify({
      session_id: this.sessionId,
      block_id: this.blockId,
      flavor: "com.superlogical.terminal",
      method: "program_status",
      params: {},
    });

    const [captureRes, titleRes, statusRes] = await Promise.allSettled([
      runProcess(rex, [
        "capture",
        "-s",
        this.sessionId,
        "-b",
        this.blockId,
        "--trim",
        "--unwrap",
      ]),
      runProcess(
        rex,
        ["api", "call", "--session", this.sessionId, "block.method", "-"],
        titleBody,
        2000,
      ),
      runProcess(
        rex,
        ["api", "call", "--session", this.sessionId, "block.method", "-"],
        statusBody,
        2000,
      ),
    ]);

    if (captureRes.status !== "fulfilled") {
      return null;
    }
    const captured = captureRes.value;

    let title = this.agent ? `${this.agent} · ${this.blockId}` : this.blockId;
      if (titleRes.status === "fulfilled") {
        try {
          const parsedTitle = JSON.parse(titleRes.value) as { title?: unknown };
          if (typeof parsedTitle.title === "string" && parsedTitle.title.trim()) {
            title = parsedTitle.title.trim();
          }
        } catch {
          // Ignore title parse failures
        }
      }

      let busy = false;
      if (statusRes.status === "fulfilled") {
        try {
          const parsedStatus = JSON.parse(statusRes.value) as { statuses?: Array<{ status?: unknown }> };
          if (Array.isArray(parsedStatus.statuses)) {
            busy = parsedStatus.statuses.some(
              (s) =>
                typeof s?.status === "string" &&
                /working|running|busy|thinking/i.test(s.status),
            );
          }
        } catch {
          // Ignore status parse failures
        }
      }

    return {
      title,
      agent: this.agent ?? "tui",
      rawText: captured,
      busy,
    };
  }
}

/** Removes trailing blanks in linear time; `/[ \t\n]+$/` is quadratic on long inner runs. */
export function trimTrailingBlanks(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === " " || text[end - 1] === "\t" || text[end - 1] === "\n")) {
    end -= 1;
  }
  return text.slice(0, end);
}

export function stripAnsi(text: string): string {
  // A capture can end inside an escape sequence, so every form also consumes a
  // truncated sequence at the end of the text. String payloads (OSC, DCS, SOS,
  // PM, APC) run until BEL or ST; an ESC that is not ST is payload, not text.
  return text
    .replace(/\x1b[\]PX^_](?:[^\x1b\x07]|\x1b(?!\\))*(?:\x07|\x1b\\|$)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*(?:[@-~]|$)/g, "") // CSI
    .replace(/\x1b(?:[ -/]*[0-~]|$)/g, ""); // charset, 2-byte, and lone ESC
}

const PROMPT_LINE_RE = /^(?:❯|›|>|You:|User:)\s+(.+)$/;

export function parseTerminalCaptureToHistory(rawText: string): {
  history: ReplayTurn[];
  trailingUserPrompt: string | null;
} {
  const cleaned = trimTrailingBlanks(
    stripAnsi(rawText).replaceAll("\r\n", "\n").replaceAll("\r", "\n"),
  );
  if (!cleaned.trim()) {
    return { history: [], trailingUserPrompt: null };
  }

  const lines = cleaned.split("\n");
  const hasPromptMarker = lines.some((line) => PROMPT_LINE_RE.test(line.trimEnd()));
  if (!hasPromptMarker) {
    return {
      history: [{ prompt: "(terminal)", reply: cleaned }],
      trailingUserPrompt: null,
    };
  }

  const history: ReplayTurn[] = [];
  let currentPrompt: string | null = null;
  let replyLines: string[] = [];

  const flushTurn = () => {
    if (currentPrompt !== null) {
      history.push({
        prompt: currentPrompt,
        reply: replyLines.join("\n").trim(),
      });
      currentPrompt = null;
      replyLines = [];
    }
  };

  for (const line of lines) {
    const match = PROMPT_LINE_RE.exec(line.trimEnd());
    if (match) {
      flushTurn();
      currentPrompt = match[1].trim();
    } else if (currentPrompt !== null) {
      replyLines.push(line);
    }
  }

  const trailingReply = replyLines.join("\n").trim();
  if (currentPrompt !== null && trailingReply === "") {
    return { history, trailingUserPrompt: currentPrompt };
  }
  flushTurn();
  return { history, trailingUserPrompt: null };
}

export function sanitizeMirrorText(text: string): string {
  let clean = "";
  for (const ch of text.replaceAll("\r\n", "\n").replaceAll("\r", "\n")) {
    const code = ch.codePointAt(0)!;
    const isC0 = code < 0x20 && ch !== "\n" && ch !== "\t";
    const isDelOrC1 = code === 0x7f || (code >= 0x80 && code <= 0x9f);
    if (!isC0 && !isDelOrC1) {
      clean += ch;
    }
  }
  return trimTrailingBlanks(clean);
}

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
  let unavailable = false;
  // Counts sends and stops, so a capture taken before one is not read as its outcome.
  let inputs = 0;
  let stops = 0;
  // Typing a message takes several `rex` calls. They run one message at a time,
  // and a stop waits for them, so that neither lands in the middle of another.
  let typing: Promise<void> = Promise.resolve();
  const listeners = new Set<() => void>();

  function notifyListeners(): void {
    for (const fn of listeners) {
      fn();
    }
  }

  function snapshot(): ChatStateSnapshot {
    return {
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
          }
          return;
        }
        sessionLabel = `${transcript.agent}: ${transcript.title}`;
        const converted = parseTerminalCaptureToHistory(transcript.rawText);
        const busy = Boolean(transcript.busy);
        const nextTurnActive = busy || (pending !== null && transcript.rawText === localSentBaselineCapture);
        const changed =
          unavailable ||
          transcript.rawText !== lastRawText ||
          converted.history.length !== history.length ||
          converted.history[converted.history.length - 1]?.reply !== history[history.length - 1]?.reply ||
          nextTurnActive !== turnActive;
        unavailable = false;
        lastRawText = transcript.rawText;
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
            }
          } catch (err) {
            pending = null;
            turnActive = false;
            localSentBaselineCapture = "";
            submission = "rejected";
            status = err instanceof Error ? err.message : "Failed to send to TUI";
            revision += 1;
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
