import { describe, expect, it } from "bun:test";
import { createRatChatClient, resolveAuthToken } from "./client";

describe("web client zero-split cookie resolution and mock timer cancellation", () => {
  it("parses tokens containing '=' and skips malformed sibling cookies", () => {
    expect(
      resolveAuthToken({
        search: "",
        metaToken: null,
        cookie: "foo=1;  rat_token=abc=def== ; bar=2",
      }),
    ).toBe("abc=def==");

    expect(
      resolveAuthToken({
        search: "",
        metaToken: null,
        cookie: "rat_token=; rat-token=fallback%2B1",
      }),
    ).toBe("fallback+1");
  });

  it("cancels pending mock send timer when stop() is called early", async () => {
    const client = createRatChatClient({ mock: true });
    const seen: string[] = [];
    const unsubscribe = client.subscribe((state) => {
      seen.push(state.status);
    });
    const sent = await client.send({
      text: "Check status",
      attachments: [],
      revision: 1,
    });
    expect(sent.status).toBe("Thinking…");

    const stopped = await client.stop({ turn_id: `turn-${sent.revision}`, revision: sent.revision });
    expect(stopped.status).toBe("Stopped");
    expect(stopped.pending).toBeNull();

    // Wait past the 250ms mock send timer to verify it was cancelled cleanly.
    await new Promise((r) => setTimeout(r, 300));
    const after = await client.getState();
    expect(after.status).toBe("Stopped");
    expect(after.offers).toEqual([]);
    expect(seen).not.toContain("Waiting for approval");
    unsubscribe();
  });
});
