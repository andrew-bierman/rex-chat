import path from "node:path";
import { hasSavedSession } from "./cli";
import { readJournalPane } from "./journal";
import { OwnerClient, OwnerError } from "./owner";
import { OWNER_PROBE_TIMEOUT_MS } from "./service-scanner";
import { resumeOwnerProcess } from "./service-spawner";
import type { ResumeSessionResponse, SessionLocation } from "./service-types";
import type { SessionActionResult, SessionController } from "./session-controller";

export interface ResumeDeps {
  demo: boolean;
  sessionsDir: string;
  ownerBin: string;
  ownerStartTimeoutMs: number;
  controllers: ReadonlyMap<string, SessionController>;
  listSessionIds: () => string[] | null;
  /** Finds the controller for a session, scanning for new owners when there is none yet. */
  resolveController: (id: string) => Promise<SessionController | null>;
  getHostLocation: () => SessionLocation;
}

/**
 * Brings back a session whose owner has exited, for example after a reboot.
 * The owner restarts the agent saved in the session's launch.json, so a client
 * never chooses what runs.
 */
export function createSessionResumer(deps: ResumeDeps): (id: string) => Promise<SessionActionResult> {
  const { demo, sessionsDir, ownerBin, ownerStartTimeoutMs, controllers, listSessionIds, resolveController } = deps;
  const resuming = new Map<string, Promise<SessionActionResult>>();

  /** Starts the owner unless one is running. Returns why the session stays offline, or null. */
  async function ensureOwner(id: string): Promise<SessionActionResult | null> {
    const stateDir = path.join(sessionsDir, id);
    const owner = new OwnerClient(stateDir);
    try {
      await owner.discover({ timeoutMs: OWNER_PROBE_TIMEOUT_MS });
      return null;
    } catch (err) {
      // An owner that is only slow still holds its lock, so a second would fail.
      if (!(err instanceof OwnerError && err.gone)) {
        return { status: 503, body: { error: "The session owner is running but does not answer. Try again." } };
      }
    }
    if (!hasSavedSession(stateDir)) {
      return { status: 409, body: { error: "This session was not saved, so it cannot be resumed." } };
    }
    // Let an existing controller see that its owner is gone. Its next sync then
    // starts over with the new owner instead of keeping the old turn.
    await controllers.get(id)?.sync().catch(() => {});
    try {
      await resumeOwnerProcess(stateDir, owner, {
        ownerBin,
        ownerStartTimeoutMs,
        originBlock: readJournalPane(stateDir),
      });
      return null;
    } catch (err) {
      // `rat-chat` may have resumed it at the same moment. The owner that lost
      // exits at once; the other answers as soon as its agent is ready.
      const other = await owner.discover({ timeoutMs: ownerStartTimeoutMs }).catch(() => null);
      if (other) return null;
      const reason = err instanceof Error ? err.message : String(err);
      return { status: 503, body: { error: `Failed to resume the session: ${reason}` } };
    }
  }

  async function resume(id: string): Promise<SessionActionResult> {
    if (!demo) {
      if (!listSessionIds()?.includes(id)) {
        return { status: 404, body: { error: `Session "${id}" not found.` } };
      }
      const failure = await ensureOwner(id);
      if (failure) return failure;
    }
    // The first lookup may join a scan that passed this session before its
    // owner was up. A second one cannot.
    const ctrl = demo ? controllers.get(id) : ((await resolveController(id)) ?? (await resolveController(id)));
    if (!ctrl) {
      return demo
        ? { status: 404, body: { error: `Session "${id}" not found.` } }
        : { status: 503, body: { error: "Owner unavailable." } };
    }
    try {
      await ctrl.sync();
    } catch {
      return { status: 503, body: { error: "Owner unavailable." } };
    }
    const body: ResumeSessionResponse = {
      session: ctrl.summary(deps.getHostLocation()),
      state: ctrl.snapshot(),
    };
    return { status: 200, body };
  }

  return (id) => {
    // Only one owner can hold a session, so concurrent requests share one start.
    let running = resuming.get(id);
    if (!running) {
      running = resume(id).finally(() => resuming.delete(id));
      resuming.set(id, running);
    }
    return running;
  };
}
