import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

export type MirrorProcessRunner = (
  bin: string,
  args: string[],
  stdinData?: string,
  timeoutMs?: number,
) => Promise<string>;

let cachedMirrorPathInput: string | null = null;
let cachedMirrorPathHome: string | null = null;
let cachedMirrorPathValue = "";

function buildMirrorPath(existingPath = process.env.PATH ?? ""): string {
  const home = os.homedir();
  if (existingPath === cachedMirrorPathInput && home === cachedMirrorPathHome) {
    return cachedMirrorPathValue;
  }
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
  for (const dir of existingPath.split(path.delimiter)) {
    if (dir && !seen.has(dir)) {
      seen.add(dir);
      dirs.push(dir);
    }
  }
  for (const dir of extraDirs) {
    if (dir && !seen.has(dir)) {
      seen.add(dir);
      dirs.push(dir);
    }
  }
  const joined = dirs.join(path.delimiter);
  cachedMirrorPathInput = existingPath;
  cachedMirrorPathHome = home;
  cachedMirrorPathValue = joined;
  return joined;
}

function decodeChunks(chunks: Buffer[]): string {
  if (chunks.length === 0) return "";
  if (chunks.length === 1) return chunks[0]!.toString("utf8");
  return Buffer.concat(chunks).toString("utf8");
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
        reject(new Error(`${path.basename(bin)} ${args[0] ?? ""} failed (${code}): ${decodeChunks(stderr).trim()}`));
        return;
      }
      resolve(decodeChunks(stdout));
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

const BUSY_STATUS_RE = /working|running|busy|thinking|streaming|generating/i;

export interface RexTerminalMirrorOptions {
  sessionId: string;
  blockId: string;
  server?: string;
  agent?: string;
  cwd?: string;
  titleTtlMs?: number;
  exec?: MirrorProcessRunner;
}

export class RexTerminalMirrorTransport implements MirrorTransport {
  private readonly sessionId: string;
  private readonly blockId: string;
  private readonly server?: string;
  private readonly agent?: string;
  private readonly titleTtlMs: number;
  private readonly exec: MirrorProcessRunner;
  private readonly statusBody: string;
  private readonly titleBody: string;
  private cachedRexBin: string | null = null;
  private cachedTitle: { value: string; expiresAt: number } | null = null;

  constructor(options: RexTerminalMirrorOptions) {
    this.sessionId = options.sessionId;
    this.blockId = options.blockId;
    this.server = options.server?.trim() || undefined;
    this.agent = options.agent;
    this.titleTtlMs = options.titleTtlMs ?? 5_000;
    this.exec = options.exec ?? runProcess;
    this.statusBody = JSON.stringify({
      session_id: this.sessionId,
      block_id: this.blockId,
      flavor: "com.superlogical.terminal",
      method: "program_status",
      params: {},
    });
    this.titleBody = JSON.stringify({
      session_id: this.sessionId,
      block_id: this.blockId,
      flavor: "com.superlogical.terminal",
      method: "title",
      params: {},
    });
  }

  private rexArgs(subArgs: string[]): string[] {
    return this.server ? ["-S", this.server, ...subArgs] : subArgs;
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
    await this.exec(this.rexBin(), this.rexArgs(["api", "call", "--session", this.sessionId, "block.event", "-"]), body);
  }

  public async pressEnter(): Promise<void> {
    await this.exec(this.rexBin(), this.rexArgs(["send-key", "-s", this.sessionId, "-b", this.blockId, "enter"]));
  }

  public async sendInterrupt(): Promise<void> {
    await this.exec(this.rexBin(), this.rexArgs(["send-key", "-s", this.sessionId, "-b", this.blockId, "ctrl+c"]));
  }

  public async focusTarget(): Promise<void> {
    const body = JSON.stringify({
      session_id: this.sessionId,
      block_id: this.blockId,
    });
    await this.exec(
      this.rexBin(),
      this.rexArgs(["api", "call", "--session", this.sessionId, "session.focus_block", "-"]),
      body,
    );
  }

  public async readTranscript(): Promise<MirrorTranscript | null> {
    const rex = this.rexBin();
    const now = Date.now();
    const useCachedTitle = this.cachedTitle !== null && now < this.cachedTitle.expiresAt;

    const capturePromise = this.exec(
      rex,
      this.rexArgs(["capture", "-s", this.sessionId, "-b", this.blockId, "--trim", "--unwrap"]),
    );
    const statusPromise = this.exec(
      rex,
      this.rexArgs(["api", "call", "--session", this.sessionId, "block.method", "-"]),
      this.statusBody,
      2000,
    );
    const titlePromise = useCachedTitle
      ? Promise.resolve(null)
      : this.exec(
          rex,
          this.rexArgs(["api", "call", "--session", this.sessionId, "block.method", "-"]),
          this.titleBody,
          2000,
        );

    const [captureRes, titleRes, statusRes] = await Promise.allSettled([
      capturePromise,
      titlePromise,
      statusPromise,
    ]);

    if (captureRes.status !== "fulfilled") {
      return null;
    }
    const captured = captureRes.value;

    let title = useCachedTitle
      ? this.cachedTitle!.value
      : (this.agent ? `${this.agent} · ${this.blockId}` : this.blockId);
    if (!useCachedTitle && titleRes.status === "fulfilled" && titleRes.value !== null) {
      try {
        const parsedTitle = JSON.parse(titleRes.value) as { title?: unknown };
        if (typeof parsedTitle.title === "string" && parsedTitle.title.trim()) {
          title = parsedTitle.title.trim();
        }
      } catch {
        // Ignore title parse failures
      }
      if (this.titleTtlMs > 0) {
        this.cachedTitle = { value: title, expiresAt: Date.now() + this.titleTtlMs };
      }
    }

    let busy = false;
    if (statusRes.status === "fulfilled") {
      try {
        const parsedStatus = JSON.parse(statusRes.value) as { statuses?: Array<{ status?: unknown }> };
        if (Array.isArray(parsedStatus.statuses)) {
          busy = parsedStatus.statuses.some(
            (s) => typeof s?.status === "string" && BUSY_STATUS_RE.test(s.status),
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
