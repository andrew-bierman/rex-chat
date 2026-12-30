import { afterEach, describe, expect, test } from "bun:test";
import type { ChatStateSnapshot } from "../src/server";
import {
  startMirrorBridgeServer,
  type MirrorTranscript,
  type MirrorTransport,
} from "../src/tui-mirror";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe("startMirrorBridgeServer caching and state invalidation", () => {
  test("preserves revision on unchanged captures and invalidates snapshot on session title or capture updates", async () => {
    let transcript: MirrorTranscript = {
      title: "Pane A",
      agent: "agy",
      rawText: "❯ Ping\nPong\n",
      busy: false,
    };

    const transport: MirrorTransport = {
      async paste() {},
      async pressEnter() {},
      async sendInterrupt() {},
      async focusTarget() {},
      async readTranscript() {
        return transcript;
      },
    };

    const bridge = await startMirrorBridgeServer({
      transport,
      activePollMs: 50,
      idlePollMs: 100,
    });
    cleanups.push(() => bridge.stop(true));

    const headers = {
      "X-Rat-Token": bridge.token,
      "X-Rat-Panel": "1",
    };

    const first = (await (
      await fetch(`${bridge.origin}/api/state`, { headers })
    ).json()) as ChatStateSnapshot;
    const second = (await (
      await fetch(`${bridge.origin}/api/state`, { headers })
    ).json()) as ChatStateSnapshot;
    expect(second.revision).toBe(first.revision);
    expect(second.history).toEqual([{ prompt: "Ping", reply: "Pong" }]);
    expect(second.session).toBe("agy: Pane A");

    // Title change with identical rawText must still refresh session label.
    transcript = { ...transcript, title: "Pane B" };
    const renamed = (await (
      await fetch(`${bridge.origin}/api/state`, { headers })
    ).json()) as ChatStateSnapshot;
    expect(renamed.session).toBe("agy: Pane B");
    expect(renamed.history).toEqual([{ prompt: "Ping", reply: "Pong" }]);

    // Capture change must invalidate parse & snapshot caches and advance revision.
    transcript = {
      ...transcript,
      rawText: "❯ Ping\nPong\n❯ Next\nDone\n",
    };
    const updated = (await (
      await fetch(`${bridge.origin}/api/state`, { headers })
    ).json()) as ChatStateSnapshot;
    expect(updated.revision).toBeGreaterThan(first.revision);
    expect(updated.history).toHaveLength(2);
    expect(updated.history[1]).toEqual({ prompt: "Next", reply: "Done" });
  });
});
