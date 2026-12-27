import { describe, expect, it } from "bun:test";
import {
  buildEventsUrl,
  buildHeaders,
  createRatChatClient,
  RatApiError,
  resolveAuthToken,
} from "./client";
import { normalizeOffers, type ChatState } from "./types";

describe("auth token resolution and headers", () => {
  it("extracts ?token= from search and immediately strips it to /", () => {
    let replacedUrl = "";
    const token = resolveAuthToken({
      search: "?token=secret-123&foo=bar",
      metaToken: "meta-fallback",
      cookie: "rat_token=cookie-fallback",
      replaceState: (url) => {
        replacedUrl = url;
      },
    });
    expect(token).toBe("secret-123");
    expect(replacedUrl).toBe("/");
  });

  it("falls back to meta token then cookie token", () => {
    expect(
      resolveAuthToken({
        search: "",
        metaToken: "meta-abc",
        cookie: "rat_token=cookie-xyz",
      }),
    ).toBe("meta-abc");

    expect(
      resolveAuthToken({
        search: "",
        metaToken: null,
        cookie: "other=1; rat_token=cookie-xyz",
      }),
    ).toBe("cookie-xyz");

    expect(
      resolveAuthToken({
        search: "",
        metaToken: null,
        cookie: "",
        sessionToken: "session-reloaded",
      }),
    ).toBe("session-reloaded");
  });

  it("ignores a cookie that is not valid percent-encoding instead of throwing", () => {
    // Another local app on the same host can set this cookie, and decoding it throws.
    const resolve = (cookie: string, sessionToken: string | null = null) =>
      resolveAuthToken({ search: "", metaToken: null, cookie, sessionToken });
    expect(() => resolve("rat_token=%E0%A4%A")).not.toThrow();
    expect(resolve("rat_token=%")).toBeNull();
    // A later well-formed cookie and the session fallback still work.
    expect(resolve("rat_token=%; rat-token=good%20token")).toBe("good token");
    expect(resolve("rat_token=%", "session-reloaded")).toBe("session-reloaded");
  });

  it("builds X-Rat-Panel and X-Rat-Token headers and SSE URL", () => {
    expect(buildHeaders("tok-1", true)).toEqual({
      "X-Rat-Panel": "1",
      "X-Rat-Token": "tok-1",
      "Content-Type": "application/json",
    });
    expect(buildHeaders(null, false)).toEqual({
      "X-Rat-Panel": "1",
    });
    expect(buildEventsUrl("tok-1")).toBe("/api/events?token=tok-1");
    expect(buildEventsUrl(null)).toBe("/api/events");
  });
});

describe("RatChatClient HTTP & mock operations", () => {
  it("sends POST /api/send, /api/permission, /api/stop with auth headers", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const baseState: ChatState = {
      session: "s-1",
      capabilities: { resourceLink: true, embeddedContext: true, image: true },
      status: "Ready",
      blocked: false,
      history: [],
      pending: null,
      pending_files: 0,
      turn: null,
      offers: [],
      revision: 4,
      submission: "complete",
    };

    const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify(baseState), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const client = createRatChatClient({
      token: "my-token",
      mock: false,
      fetchFn: fakeFetch,
    });

    await client.getState();
    await client.send({ text: "hi", attachments: [], revision: 4 });
    await client.respondPermission({
      turn_id: "t-1",
      permission_id: "p-1",
      option_id: "allow_once",
      revision: 4,
    });
    await client.stop({ turn_id: "t-1", revision: 4 });

    expect(calls.map((c) => c.url)).toEqual([
      "/api/state",
      "/api/send",
      "/api/permission",
      "/api/stop",
    ]);
    expect(calls[1].init.headers).toEqual({
      "X-Rat-Panel": "1",
      "X-Rat-Token": "my-token",
      "Content-Type": "application/json",
    });
  });

  it("treats 4xx, 502 and 503 as definitive and other 5xx errors as unconfirmed", async () => {
    const client409 = createRatChatClient({
      token: null,
      mock: false,
      fetchFn: async () =>
        new Response(JSON.stringify({ error: "Stale revision" }), {
          status: 409,
        }),
    });

    await expect(client409.getState()).rejects.toMatchObject({
      name: "RatApiError",
      message: "Stale revision",
      definitive: true,
    });

    // The bridge answers 502/503 only when it did not act on the request.
    expect(new RatApiError("Owner unavailable.", 503).definitive).toBe(true);
    expect(new RatApiError("Failed to interrupt TUI.", 502).definitive).toBe(true);
    expect(new RatApiError("Internal error.", 500).definitive).toBe(false);
    expect(new RatApiError("Network", 0).definitive).toBe(false);
  });

  it("normalizes both tuple and object permission offers", () => {
    const groups = normalizeOffers([
      ["t1", "p1", "allow_once", "Allow once", "Run ls?"],
      ["t1", "p1", "reject_once", "Reject", "Run ls?"],
      {
        turn_id: "t1",
        permission_id: "p2",
        option_id: "allow_always",
        label: "Always",
        title: "Read file?",
      },
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0].options.map((o) => o.option_id)).toEqual([
      "allow_once",
      "reject_once",
    ]);
    expect(groups[1].permission_id).toBe("p2");
  });

  it("supports standalone mock mode", async () => {
    const client = createRatChatClient({ mock: true });
    expect(client.isMock).toBe(true);
    const initial = await client.getState();
    expect(initial.session).toBe("rat-demo-01");
    expect(initial.history.length).toBeGreaterThan(0);
  });
});
