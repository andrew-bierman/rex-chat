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
