import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAugmentedPath } from "./cli";
import type { OwnerClient } from "./owner";
import type { PresetConfig } from "./service-types";

export interface SpawnOwnerParams {
  id: string;
  stateDir: string;
  preset: PresetConfig;
  cwd?: string;
}

export interface OwnerProcess {
  kill(): void;
}

export interface StartOwnerOptions {
  ownerBin: string;
  ownerStartTimeoutMs: number;
  spawnOwner?: (params: SpawnOwnerParams) => Promise<void>;
}

/** Starts the owner of a new session. */
export async function startOwnerProcess(
  params: SpawnOwnerParams,
  owner: OwnerClient,
  options: StartOwnerOptions,
): Promise<OwnerProcess> {
  if (options.spawnOwner) {
    await options.spawnOwner(params);
    return { kill: () => {} };
  }
  fs.mkdirSync(params.stateDir, { recursive: true, mode: 0o700 });
  return launchOwner(params.stateDir, ["create", ...params.preset.command], owner, {
    ownerBin: options.ownerBin,
    ownerStartTimeoutMs: options.ownerStartTimeoutMs,
    cwd: params.cwd,
  });
}

export interface ResumeOwnerOptions {
  ownerBin: string;
  ownerStartTimeoutMs: number;
  /** The Rex block the session belongs to. The owner refuses a journal saved for another one. */
  originBlock?: string | null;
}

/** Starts an owner for a saved session, which restarts the agent recorded in its launch.json. */
export function resumeOwnerProcess(
  stateDir: string,
  owner: OwnerClient,
  options: ResumeOwnerOptions,
): Promise<OwnerProcess> {
  const { ownerBin, ownerStartTimeoutMs, originBlock } = options;
  return launchOwner(stateDir, ["resume"], owner, {
    ownerBin,
    ownerStartTimeoutMs,
    env: originBlock ? { RAT_ORIGIN_BLOCK: originBlock } : {},
  });
}

interface LaunchOptions {
  ownerBin: string;
  ownerStartTimeoutMs: number;
  cwd?: string;
  env?: Record<string, string>;
}

/** Runs the owner and resolves once it answers, which is after its agent has a session. */
async function launchOwner(
  stateDir: string,
  args: string[],
  owner: OwnerClient,
  options: LaunchOptions,
): Promise<OwnerProcess> {
  const stderrPath = path.join(stateDir, "owner.stderr.log");
  const stderrFd = fs.openSync(stderrPath, "w", 0o600);
  let child: ChildProcess;
  try {
    child = spawn(options.ownerBin, [stateDir, ...args], {
      cwd: options.cwd ?? os.homedir(),
      detached: true,
      stdio: ["ignore", "ignore", stderrFd],
      env: {
        ...process.env,
        PATH: buildAugmentedPath(),
        ...options.env,
      },
    });
  } finally {
    fs.closeSync(stderrFd);
  }
  const stderrDetail = (): string => {
    try {
      const detail = fs.readFileSync(stderrPath, "utf8").trim();
      return detail ? `: ${detail.slice(-500)}` : "";
    } catch {
      return "";
    }
  };
  // A missing binary or bad cwd surfaces as an "error" event; with no listener
  // that is an uncaught exception. An owner that rejects its arguments, or
  // whose agent refuses a session, exits. Report both right away.
  const failed = new Promise<never>((_, reject) => {
    child.once("error", (err) => {
      reject(new Error(`could not run ${options.ownerBin}: ${err.message}`));
    });
    child.once("exit", (code, signal) => {
      const status = signal !== null ? `signal ${signal}` : `exit code ${code ?? 1}`;
      reject(new Error(`${options.ownerBin} exited (${status}) before opening its socket${stderrDetail()}`));
    });
  });
  failed.catch(() => {
    // The owner exiting after startup is not a spawn failure.
  });
  child.unref();
  const kill = () => {
    try {
      child.kill();
    } catch {
      // already gone
    }
  };

  // The socket appears before the agent has a session, so its existence does
  // not mean the owner is ready. Only an answer does.
  const deadline = Date.now() + options.ownerStartTimeoutMs;
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for the agent to start${stderrDetail()}`);
      }
      const ready = await Promise.race([
        owner.discover({ timeoutMs: remaining }).then(
          () => true,
          () => false,
        ),
        failed,
      ]);
      if (ready) return { kill };
      await Promise.race([new Promise((r) => setTimeout(r, 50)), failed]);
    }
  } catch (err) {
    kill();
    throw err;
  }
}
