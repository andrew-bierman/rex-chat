import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { buildAugmentedPath } from "../src/cli";
import { OwnerClient, type DiscoverResult } from "../src/owner";
import {
  startOwnerProcess,
  type OwnerProcess,
  type SpawnOwnerParams,
} from "../src/service-spawner";
import type { PresetConfig } from "../src/service-types";
import { makeTempStateDir, waitFor } from "./mock-owner";

const cleanups: Array<() => Promise<void> | void> = [];
const originalPath = process.env.PATH;
const originalTestMarker = process.env.RAT_SPAWNER_TEST_MARKER;
const sleepBin = ["/bin/sleep", "/usr/bin/sleep"].find((p) => fs.existsSync(p)) ?? "sleep";
const mvBin = ["/bin/mv", "/usr/bin/mv"].find((p) => fs.existsSync(p)) ?? "mv";

function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function makeTempDir(prefix: string): string {
  const dir = makeTempStateDir(prefix);
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeExecutableScript(filePath: string, body: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `#!/bin/sh\n${body}\n`, "utf8");
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function makeFakeOwner(
  discoverImpl: (options?: { timeoutMs?: number }) => Promise<DiscoverResult>,
): OwnerClient {
  return {
    discover: discoverImpl,
  } as unknown as OwnerClient;
}

const sampleDiscovery: DiscoverResult = {
  protocol_version: 1,
  acp_session_id: "acp-spawner-test",
  prompt_capabilities: {},
};

const defaultPreset: PresetConfig = {
  id: "test-agent",
  label: "Test Agent",
  command: ["agent-bin", "--flag", "value with spaces"],
};

afterEach(async () => {
  if (originalPath === undefined) {
    delete process.env.PATH;
  } else {
    process.env.PATH = originalPath;
  }
  if (originalTestMarker === undefined) {
    delete process.env.RAT_SPAWNER_TEST_MARKER;
  } else {
    process.env.RAT_SPAWNER_TEST_MARKER = originalTestMarker;
  }
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("startOwnerProcess custom spawnOwner hook", () => {
  test("delegates to spawnOwner with exact params and returns a no-op kill handle", async () => {
    const root = makeTempDir("sp-hook");
    const stateDir = path.join(root, "never-created");
    const received: SpawnOwnerParams[] = [];
    let discoverCalls = 0;

    const params: SpawnOwnerParams = {
      id: "chat-custom-1",
      stateDir,
      preset: defaultPreset,
      cwd: root,
    };
    const owner = makeFakeOwner(async () => {
      discoverCalls += 1;
      return sampleDiscovery;
    });

    const proc: OwnerProcess = await startOwnerProcess(params, owner, {
      ownerBin: path.join(root, "nonexistent-owner-bin"),
      ownerStartTimeoutMs: 5_000,
      spawnOwner: async (p) => {
        received.push(p);
      },
    });

    expect(received).toEqual([params]);
    expect(discoverCalls).toBe(0);
    expect(fs.existsSync(stateDir)).toBe(false);
    expect(() => proc.kill()).not.toThrow();
    expect(() => proc.kill()).not.toThrow();
  });

  test("propagates errors thrown by spawnOwner", async () => {
    const root = makeTempDir("sp-hook-err");
    let discoverCalls = 0;
    const owner = makeFakeOwner(async () => {
      discoverCalls += 1;
      return sampleDiscovery;
    });

    await expect(
      startOwnerProcess(
        { id: "chat-err", stateDir: path.join(root, "state"), preset: defaultPreset },
        owner,
        {
          ownerBin: "/usr/bin/false",
          ownerStartTimeoutMs: 5_000,
          spawnOwner: async () => {
            throw new Error("custom spawn rejected");
          },
        },
      ),
    ).rejects.toThrow("custom spawn rejected");
    expect(discoverCalls).toBe(0);
  });
});

describe("startOwnerProcess spawn options, cwd, env, and stderr", () => {
  test("creates nested stateDir, passes argv/cwd/augmented env, captures stderr, and kills child cleanly", async () => {
    const root = makeTempDir("sp-opts");
    const stateDir = path.join(root, "nested", "session-1");
    const customCwd = path.join(root, "work");
    fs.mkdirSync(customCwd);

    const customPathDir = path.join(root, "custom-bin");
    fs.mkdirSync(customPathDir);
    process.env.PATH = customPathDir;
    process.env.RAT_SPAWNER_TEST_MARKER = "marker-value-42";
    const expectedPath = buildAugmentedPath();

    const recordFile = path.join(root, "spawn-record.txt");
    const recordTmp = `${recordFile}.tmp`;
    const pidFile = path.join(root, "child.pid");
    const pidTmp = `${pidFile}.tmp`;
    const bin = writeExecutableScript(
      path.join(root, "fake-owner.sh"),
      [
        `printf '%s\\n' "$$" > ${shQuote(pidTmp)} && ${shQuote(mvBin)} ${shQuote(pidTmp)} ${shQuote(pidFile)}`,
        "echo 'owner booting on stderr' >&2",
        "{",
        "  printf 'CWD=%s\\n' \"$(pwd -P)\"",
        "  printf 'PATH=%s\\n' \"$PATH\"",
        "  printf 'MARKER=%s\\n' \"$RAT_SPAWNER_TEST_MARKER\"",
        "  printf 'ARGC=%s\\n' \"$#\"",
        "  for arg in \"$@\"; do",
        "    printf 'ARG=%s\\n' \"$arg\"",
        "  done",
        `} > ${shQuote(recordTmp)} && ${shQuote(mvBin)} ${shQuote(recordTmp)} ${shQuote(recordFile)}`,
        `exec ${shQuote(sleepBin)} 30`,
      ].join("\n"),
    );

    const owner = makeFakeOwner(async () => {
      if (!fs.existsSync(recordFile)) {
        throw new Error("not ready yet");
      }
      return sampleDiscovery;
    });

    const proc = await startOwnerProcess(
      {
        id: "chat-opts",
        stateDir,
        preset: defaultPreset,
        cwd: customCwd,
      },
      owner,
      {
        ownerBin: bin,
        ownerStartTimeoutMs: 5_000,
      },
    );
    cleanups.push(() => proc.kill());

    const stderrLogPath = path.join(stateDir, "owner.stderr.log");
    expect(fs.existsSync(stateDir)).toBe(true);
    expect(fs.existsSync(stderrLogPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(stateDir).mode & 0o077).toBe(0);
      expect(fs.statSync(stderrLogPath).mode & 0o077).toBe(0);
    }

    const lines = fs.readFileSync(recordFile, "utf8").trimEnd().split("\n");
    expect(lines).toEqual([
      `CWD=${fs.realpathSync(customCwd)}`,
      `PATH=${expectedPath}`,
      "MARKER=marker-value-42",
      "ARGC=5",
      `ARG=${stateDir}`,
      "ARG=create",
      "ARG=agent-bin",
      "ARG=--flag",
      "ARG=value with spaces",
    ]);

    const pathSegments = expectedPath.split(path.delimiter);
    expect(pathSegments[0]).toBe(customPathDir);
    expect(pathSegments).toContain(path.join(os.homedir(), ".local", "bin"));
    expect(pathSegments).toContain(path.join(os.homedir(), ".bun", "bin"));
    expect(new Set(pathSegments).size).toBe(pathSegments.length);

    await waitFor(
      () => fs.readFileSync(stderrLogPath, "utf8").includes("owner booting on stderr"),
      2_000,
      "stderr log write",
    );

    const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
    expect(isProcessAlive(childPid)).toBe(true);

    proc.kill();
    await waitFor(() => !isProcessAlive(childPid), 2_000, "spawned child exit after kill");
    expect(() => proc.kill()).not.toThrow();
  });

  test("defaults cwd to os.homedir() when params.cwd is omitted", async () => {
    const root = makeTempDir("sp-home-cwd");
    const stateDir = path.join(root, "state");
    const cwdFile = path.join(root, "cwd.txt");
    const cwdTmp = `${cwdFile}.tmp`;
    const bin = writeExecutableScript(
      path.join(root, "print-cwd.sh"),
      `pwd -P > ${shQuote(cwdTmp)} && ${shQuote(mvBin)} ${shQuote(cwdTmp)} ${shQuote(cwdFile)}\nexec ${shQuote(sleepBin)} 30`,
    );

    const owner = makeFakeOwner(async () => {
      if (!fs.existsSync(cwdFile)) {
        throw new Error("waiting for cwd capture");
      }
      return sampleDiscovery;
    });

    const proc = await startOwnerProcess(
      { id: "chat-home", stateDir, preset: { id: "p", label: "P", command: ["cmd"] } },
      owner,
      { ownerBin: bin, ownerStartTimeoutMs: 5_000 },
    );
    cleanups.push(() => proc.kill());

    expect(fs.readFileSync(cwdFile, "utf8").trim()).toBe(fs.realpathSync(os.homedir()));
  });

  test("truncates stale owner.stderr.log from an earlier run", async () => {
    const root = makeTempDir("sp-trunc");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "owner.stderr.log"), "stale previous error\n", "utf8");

    const bin = writeExecutableScript(
      path.join(root, "fail-fresh.sh"),
      "echo 'fresh startup error' >&2\nexit 1",
    );

    const owner = makeFakeOwner(async () => {
      throw new Error("not ready");
    });

    try {
      await startOwnerProcess(
        { id: "chat-trunc", stateDir, preset: defaultPreset },
        owner,
        { ownerBin: bin, ownerStartTimeoutMs: 5_000 },
      );
      expect.unreachable("Expected startup failure");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).toContain("fresh startup error");
      expect(msg).not.toContain("stale previous error");
    }
  });

  test("does not trigger an unhandled rejection if the owner exits after startup completes", async () => {
    const root = makeTempDir("sp-post-exit");
    const stateDir = path.join(root, "state");
    const bin = writeExecutableScript(
      path.join(root, "short-lived.sh"),
      `exec '${sleepBin}' 0.1`,
    );

    const owner = makeFakeOwner(async () => sampleDiscovery);
    const proc = await startOwnerProcess(
      { id: "chat-post-exit", stateDir, preset: defaultPreset },
      owner,
      { ownerBin: bin, ownerStartTimeoutMs: 5_000 },
    );
    cleanups.push(() => proc.kill());

    // Give the short-lived child time to exit after startOwnerProcess resolved.
    await new Promise((r) => setTimeout(r, 180));
  });
});

describe("startOwnerProcess readiness polling", () => {
  test("retries owner.discover until ready and passes remaining timeout budget", async () => {
    const root = makeTempDir("sp-retry");
    const stateDir = path.join(root, "state");
    const bin = writeExecutableScript(path.join(root, "sleep.sh"), `exec '${sleepBin}' 30`);

    const observedTimeouts: number[] = [];
    let attempts = 0;
    const owner = makeFakeOwner(async (opts) => {
      attempts += 1;
      if (opts?.timeoutMs !== undefined) {
        observedTimeouts.push(opts.timeoutMs);
      }
      if (attempts < 3) {
        throw new Error("socket not ready");
      }
      return sampleDiscovery;
    });

    const proc = await startOwnerProcess(
      { id: "chat-retry", stateDir, preset: defaultPreset },
      owner,
      { ownerBin: bin, ownerStartTimeoutMs: 5_000 },
    );
    cleanups.push(() => proc.kill());

    expect(attempts).toBe(3);
    expect(observedTimeouts.length).toBe(3);
    expect(observedTimeouts[0]).toBeGreaterThan(0);
    expect(observedTimeouts[0]).toBeLessThanOrEqual(5_000);
    expect(observedTimeouts[2]).toBeLessThanOrEqual(observedTimeouts[0]);
  });

  test("resolves once a real OwnerClient Unix socket answers discover", async () => {
    const root = makeTempDir("sp-real-sock");
    const stateDir = path.join(root, "s");
    const sockPath = path.join(stateDir, "sock");
    const bin = writeExecutableScript(path.join(root, "sleep.sh"), `exec '${sleepBin}' 30`);

    const owner = new OwnerClient(stateDir);
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      const chunks: Buffer[] = [];
      socket.on("error", () => {});
      socket.on("data", (c) => chunks.push(typeof c === "string" ? Buffer.from(c) : c));
      socket.on("end", () => {
        const req = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { op: string };
        if (req.op === "discover") {
          socket.end(JSON.stringify({ result: sampleDiscovery }));
        } else {
          socket.end(JSON.stringify({ error: "unexpected op" }));
        }
      });
    });

    const listenTimer = setTimeout(() => {
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      server.listen(sockPath);
    }, 75);
    cleanups.push(async () => {
      clearTimeout(listenTimer);
      await new Promise<void>((resolve) => {
        if (server.listening) {
          server.close(() => resolve());
        } else {
          resolve();
        }
      });
    });

    const proc = await startOwnerProcess(
      { id: "chat-sock", stateDir, preset: defaultPreset },
      owner,
      { ownerBin: bin, ownerStartTimeoutMs: 5_000 },
    );
    cleanups.push(() => proc.kill());

    const discovered = await owner.discover();
    expect(discovered.acp_session_id).toBe("acp-spawner-test");
  });
});

describe("startOwnerProcess error handling", () => {
  test("fails fast when ownerBin does not exist", async () => {
    const root = makeTempDir("sp-enoent");
    const missingBin = path.join(root, "no-such-owner");
    const owner = makeFakeOwner(async () => new Promise<DiscoverResult>(() => {}));

    const startedAt = Date.now();
    await expect(
      startOwnerProcess(
        { id: "chat-enoent", stateDir: path.join(root, "state"), preset: defaultPreset },
        owner,
        { ownerBin: missingBin, ownerStartTimeoutMs: 30_000 },
      ),
    ).rejects.toThrow(new RegExp(`could not run ${missingBin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:`));
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  test("fails fast when ownerBin is not executable", async () => {
    if (process.platform === "win32") return;
    const root = makeTempDir("sp-eacces");
    const nonExecBin = path.join(root, "not-executable");
    fs.writeFileSync(nonExecBin, "#!/bin/sh\nexit 0\n", "utf8");
    fs.chmodSync(nonExecBin, 0o644);
    const owner = makeFakeOwner(async () => new Promise<DiscoverResult>(() => {}));

    await expect(
      startOwnerProcess(
        { id: "chat-eacces", stateDir: path.join(root, "state"), preset: defaultPreset },
        owner,
        { ownerBin: nonExecBin, ownerStartTimeoutMs: 30_000 },
      ),
    ).rejects.toThrow(/could not run /);
  });

  test("fails fast when params.cwd does not exist", async () => {
    const root = makeTempDir("sp-badcwd");
    const bin = writeExecutableScript(path.join(root, "ok.sh"), `exec '${sleepBin}' 30`);
    const owner = makeFakeOwner(async () => new Promise<DiscoverResult>(() => {}));

    await expect(
      startOwnerProcess(
        {
          id: "chat-badcwd",
          stateDir: path.join(root, "state"),
          preset: defaultPreset,
          cwd: path.join(root, "missing-cwd"),
        },
        owner,
        { ownerBin: bin, ownerStartTimeoutMs: 30_000 },
      ),
    ).rejects.toThrow(/could not run /);
  });

  test("rejects cleanly when spawn throws synchronously (e.g. NUL byte in ownerBin)", async () => {
    const root = makeTempDir("sp-sync-throw");
    const owner = makeFakeOwner(async () => sampleDiscovery);

    await expect(
      startOwnerProcess(
        { id: "chat-nul", stateDir: path.join(root, "state"), preset: defaultPreset },
        owner,
        { ownerBin: "/bin/sh\0bad", ownerStartTimeoutMs: 5_000 },
      ),
    ).rejects.toThrow();
  });

  test("reports non-zero early exit code with stderr detail", async () => {
    const root = makeTempDir("sp-exit-nonzero");
    const bin = writeExecutableScript(
      path.join(root, "fail-42.sh"),
      "echo 'bad preset argument' >&2\nexit 42",
    );
    const owner = makeFakeOwner(async () => new Promise<DiscoverResult>(() => {}));

    await expect(
      startOwnerProcess(
        { id: "chat-42", stateDir: path.join(root, "state"), preset: defaultPreset },
        owner,
        { ownerBin: bin, ownerStartTimeoutMs: 30_000 },
      ),
    ).rejects.toThrow(`${bin} exited (exit code 42) before opening its socket: bad preset argument`);
  });

  test("reports exit code 0 before opening socket without trailing colon when stderr is empty", async () => {
    const root = makeTempDir("sp-exit-zero");
    const bin = writeExecutableScript(path.join(root, "exit-0.sh"), "exit 0");
    const owner = makeFakeOwner(async () => new Promise<DiscoverResult>(() => {}));

    try {
      await startOwnerProcess(
        { id: "chat-0", stateDir: path.join(root, "state"), preset: defaultPreset },
        owner,
        { ownerBin: bin, ownerStartTimeoutMs: 30_000 },
      );
      expect.unreachable("Expected early exit error");
    } catch (err) {
      expect((err as Error).message).toBe(`${bin} exited (exit code 0) before opening its socket`);
    }
  });

  test("reports signal termination when child is killed before opening its socket", async () => {
    if (process.platform === "win32") return;
    const root = makeTempDir("sp-signal");
    const bin = writeExecutableScript(
      path.join(root, "self-kill.sh"),
      "echo 'dying on signal' >&2\nkill -KILL $$",
    );
    const owner = makeFakeOwner(async () => new Promise<DiscoverResult>(() => {}));

    await expect(
      startOwnerProcess(
        { id: "chat-sig", stateDir: path.join(root, "state"), preset: defaultPreset },
        owner,
        { ownerBin: bin, ownerStartTimeoutMs: 30_000 },
      ),
    ).rejects.toThrow(`${bin} exited (signal SIGKILL) before opening its socket: dying on signal`);
  });

  test("truncates stderr detail in error messages to the last 500 characters", async () => {
    const root = makeTempDir("sp-tail");
    const longErrFile = path.join(root, "long-stderr.txt");
    const prefix = "HEAD_SHOULD_BE_TRUNCATED_";
    const suffix = "_TAIL_MUST_SURVIVE";
    const body = `${prefix}${"x".repeat(650)}${suffix}`;
    fs.writeFileSync(longErrFile, `${body}\n`, "utf8");

    const bin = writeExecutableScript(
      path.join(root, "long-err.sh"),
      `cat '${longErrFile}' >&2\nexit 1`,
    );
    const owner = makeFakeOwner(async () => new Promise<DiscoverResult>(() => {}));

    try {
      await startOwnerProcess(
        { id: "chat-tail", stateDir: path.join(root, "state"), preset: defaultPreset },
        owner,
        { ownerBin: bin, ownerStartTimeoutMs: 30_000 },
      );
      expect.unreachable("Expected early exit error");
    } catch (err) {
      const msg = (err as Error).message;
      const marker = "before opening its socket: ";
      const idx = msg.indexOf(marker);
      expect(idx).toBeGreaterThan(-1);
      const detail = msg.slice(idx + marker.length);
      expect(detail.length).toBe(500);
      expect(detail.endsWith(suffix)).toBe(true);
      expect(detail).not.toContain(prefix);
    }
  });

  test("interrupts retry wait immediately when child exits after a failed discover attempt", async () => {
    const root = makeTempDir("sp-exit-sleep");
    const bin = writeExecutableScript(
      path.join(root, "delayed-exit.sh"),
      `'${sleepBin}' 0.03\necho 'late crash' >&2\nexit 7`,
    );
    const owner = makeFakeOwner(async () => {
      throw new Error("socket missing");
    });

    await expect(
      startOwnerProcess(
        { id: "chat-late", stateDir: path.join(root, "state"), preset: defaultPreset },
        owner,
        { ownerBin: bin, ownerStartTimeoutMs: 30_000 },
      ),
    ).rejects.toThrow(`${bin} exited (exit code 7) before opening its socket: late crash`);
  });

  test("times out with stderr detail and kills the spawned child process", async () => {
    const root = makeTempDir("sp-timeout");
    const pidFile = path.join(root, "hang.pid");
    const pidTmp = `${pidFile}.tmp`;
    const bin = writeExecutableScript(
      path.join(root, "hang.sh"),
      `printf '%s\\n' "$$" > ${shQuote(pidTmp)} && ${shQuote(mvBin)} ${shQuote(pidTmp)} ${shQuote(pidFile)}\necho 'still initializing agent' >&2\nexec ${shQuote(sleepBin)} 30`,
    );
    const owner = makeFakeOwner(async () => {
      throw new Error("not ready");
    });

    await expect(
      startOwnerProcess(
        { id: "chat-timeout", stateDir: path.join(root, "state"), preset: defaultPreset },
        owner,
        { ownerBin: bin, ownerStartTimeoutMs: 350 },
      ),
    ).rejects.toThrow("Timed out waiting for the agent to start: still initializing agent");

    const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
    await waitFor(() => !isProcessAlive(childPid), 2_000, "timed-out child termination");
  });

  test("times out immediately and kills child when ownerStartTimeoutMs is 0", async () => {
    const root = makeTempDir("sp-timeout-zero");
    const pidFile = path.join(root, "hang0.pid");
    const pidTmp = `${pidFile}.tmp`;
    const bin = writeExecutableScript(
      path.join(root, "hang0.sh"),
      `printf '%s\\n' "$$" > ${shQuote(pidTmp)} && ${shQuote(mvBin)} ${shQuote(pidTmp)} ${shQuote(pidFile)}\nexec ${shQuote(sleepBin)} 30`,
    );
    let discoverCalls = 0;
    const owner = makeFakeOwner(async () => {
      discoverCalls += 1;
      return sampleDiscovery;
    });

    await expect(
      startOwnerProcess(
        { id: "chat-t0", stateDir: path.join(root, "state"), preset: defaultPreset },
        owner,
        { ownerBin: bin, ownerStartTimeoutMs: 0 },
      ),
    ).rejects.toThrow(/Timed out waiting for the agent to start/);
    expect(discoverCalls).toBe(0);

    if (fs.existsSync(pidFile)) {
      const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(childPid) && childPid > 0) {
        await waitFor(() => !isProcessAlive(childPid), 2_000, "zero-timeout child termination");
      }
    }
  });
});
