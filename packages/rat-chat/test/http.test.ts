import { describe, expect, test } from "bun:test";
import type { ResolvedAsset } from "../src/assets";
import {
  BRIDGE_CSP_HEADER,
  canPushSnapshot,
  createBridgeSseResponse,
  isBridgeApiAuthorized,
  jsonResponse,
  parseCookies,
  parseRequestUrl,
  readCookie,
  readJsonBody,
  securityHeaders,
  serveBridgeAsset,
} from "../src/http";

const TOKEN = "0123456789abcdef0123456789abcdef";
const BASE = "http://127.0.0.1:8080";

function postJson(body: string, headers: Record<string, string> = {}): Request {
  return new Request(`${BASE}/api/send`, { method: "POST", body, headers });
}

function streamingRequest(body: string): Request {
  const bytes = new TextEncoder().encode(body);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return new Request(`${BASE}/api/send`, { method: "POST", body: stream });
}

function authCheck(
  headers: Record<string, string>,
  allowQueryToken: boolean,
  path = "/api/state",
): ReturnType<typeof isBridgeApiAuthorized> {
  const req = new Request(`${BASE}${path}`, { headers });
  return isBridgeApiAuthorized(req, new URL(req.url), TOKEN, allowQueryToken);
}

describe("parseRequestUrl", () => {
  test("returns the parsed URL for a well-formed request", () => {
    const url = parseRequestUrl(new Request(`${BASE}/api/state?token=abc`));
    expect(url?.pathname).toBe("/api/state");
    expect(url?.searchParams.get("token")).toBe("abc");
  });

  test("returns null instead of throwing for a malformed URL", () => {
    expect(parseRequestUrl({ url: "http://[::bad" } as Request)).toBeNull();
    expect(parseRequestUrl({ url: "" } as Request)).toBeNull();
  });
});

describe("securityHeaders & BRIDGE_CSP_HEADER", () => {
  test("returns the hardening defaults without a CSP", () => {
    expect(securityHeaders()).toEqual({
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
    });
  });

  test("adds the CSP when provided and lets extra headers override defaults", () => {
    const headers = securityHeaders({ "Cache-Control": "max-age=60", "X-Extra": "1" }, BRIDGE_CSP_HEADER);
    expect(headers["Content-Security-Policy"]).toBe(BRIDGE_CSP_HEADER);
    expect(headers["Cache-Control"]).toBe("max-age=60");
    expect(headers["X-Extra"]).toBe("1");
    expect(headers["X-Frame-Options"]).toBe("DENY");
  });

  test("an empty CSP string is treated as absent", () => {
    expect("Content-Security-Policy" in securityHeaders({}, "")).toBe(false);
  });

  test("the bridge CSP is same-origin only and forbids script eval", () => {
    const directives = new Map(
      BRIDGE_CSP_HEADER.split(";").map((d) => {
        const [name, ...values] = d.trim().split(/\s+/);
        return [name ?? "", values] as const;
      }),
    );
    expect(directives.get("default-src")).toEqual(["'self'"]);
    expect(directives.get("connect-src")).toEqual(["'self'"]);
    expect(directives.get("img-src")).toEqual(["'self'", "data:"]);
    expect(directives.has("script-src")).toBe(false);
    expect(BRIDGE_CSP_HEADER).not.toContain("unsafe-eval");
  });
});

describe("jsonResponse", () => {
  test("serializes the body with JSON content type and security headers", async () => {
    const res = jsonResponse(201, { ok: true, items: [1, 2] });
    expect(res.status).toBe(201);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBeNull();
    expect(await res.json()).toEqual({ ok: true, items: [1, 2] });
  });

  test("merges extra headers and applies a CSP", async () => {
    const res = jsonResponse(409, { error: "conflict" }, { "Retry-After": "1" }, BRIDGE_CSP_HEADER);
    expect(res.status).toBe(409);
    expect(res.headers.get("retry-after")).toBe("1");
    expect(res.headers.get("content-security-policy")).toBe(BRIDGE_CSP_HEADER);
    expect(await res.text()).toBe('{"error":"conflict"}');
  });
});

describe("parseCookies", () => {
  test("returns an empty object for missing or empty headers", () => {
    expect(parseCookies(null)).toEqual({});
    expect(parseCookies("")).toEqual({});
  });

  test("splits pairs, trims whitespace, and keeps '=' inside values", () => {
    expect(parseCookies(" rat_panel = abc ; theme=dark;b64=YQ==")).toEqual({
      rat_panel: "abc",
      theme: "dark",
      b64: "YQ==",
    });
  });

  test("skips parts without '=' or leading '=' and lets later duplicates win", () => {
    expect(parseCookies("novalue;=orphan; a=1; a=2; empty=")).toEqual({ a: "2", empty: "" });
  });

  test("readCookie matches parseCookies without map allocation, including whitespace and duplicates", () => {
    expect(readCookie(null, "rat_panel")).toBeNull();
    expect(readCookie("", "rat_panel")).toBeNull();
    expect(readCookie(" rat_panel_extra = no ; rat_panel = first ; other=1 ; rat_panel = second ", "rat_panel")).toBe(
      "second",
    );
    expect(readCookie("theme=dark; rat_panel_prefix=123", "rat_panel")).toBeNull();
    expect(readCookie("rat_panel=", "rat_panel")).toBe("");
  });
});

describe("canPushSnapshot", () => {
  test("tracks the real stream queue against its high-water mark", () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    new ReadableStream<Uint8Array>(
      {
        start(c) {
          controller = c;
        },
      },
      { highWaterMark: 1 },
    );
    if (!controller) throw new Error("stream did not start");
    expect(canPushSnapshot(controller)).toBe(true);
    controller.enqueue(new Uint8Array([1]));
    expect(canPushSnapshot(controller)).toBe(false);
  });

  test("allows pushes when desiredSize is unknown and blocks when the queue is full", () => {
    expect(canPushSnapshot({ desiredSize: null } as ReadableStreamDefaultController<Uint8Array>)).toBe(true);
    expect(canPushSnapshot({ desiredSize: 3 } as ReadableStreamDefaultController<Uint8Array>)).toBe(true);
    expect(canPushSnapshot({ desiredSize: 0 } as ReadableStreamDefaultController<Uint8Array>)).toBe(false);
    expect(canPushSnapshot({ desiredSize: -1 } as ReadableStreamDefaultController<Uint8Array>)).toBe(false);
  });
});

describe("readJsonBody", () => {
  test("parses a JSON object within the limit", async () => {
    await expect(readJsonBody(postJson('{"text":"hi","n":1}'), 1024)).resolves.toEqual({ text: "hi", n: 1 });
  });

  test("accepts a body exactly at the limit", async () => {
    const body = '{"a":1}';
    await expect(readJsonBody(postJson(body), body.length)).resolves.toEqual({ a: 1 });
  });

  test.each(["abc", "-1", "4096", "Infinity"])(
    "rejects a Content-Length of %p before reading the body",
    async (contentLength) => {
      const req = { headers: new Headers({ "content-length": contentLength }) } as Request;
      await expect(readJsonBody(req, 1024)).rejects.toThrow("Request body exceeds size limit.");
    },
  );

  test("rejects an empty body", async () => {
    await expect(readJsonBody(new Request(`${BASE}/api/send`, { method: "POST" }), 1024)).rejects.toThrow(
      "Invalid request body size.",
    );
  });

  test("rejects an oversized body that arrives without a Content-Length", async () => {
    const req = streamingRequest(JSON.stringify({ text: "x".repeat(64) }));
    expect(req.headers.get("content-length")).toBeNull();
    await expect(readJsonBody(req, 16)).rejects.toThrow("Invalid request body size.");
  });

  test("rejects invalid JSON", async () => {
    await expect(readJsonBody(postJson("{not json"), 1024)).rejects.toThrow(SyntaxError);
  });

  test.each(["[1,2]", "null", "42", '"text"', "true"])("rejects non-object JSON %p", async (body) => {
    await expect(readJsonBody(postJson(body), 1024)).rejects.toThrow("Expected JSON object.");
  });
});

describe("isBridgeApiAuthorized", () => {
  test("accepts the X-Rat-Token header with X-Rat-Panel when query tokens are disabled", () => {
    expect(authCheck({ "x-rat-token": TOKEN, "x-rat-panel": "1" }, false)).toEqual({ ok: true });
  });

  test("accepts the rat_panel cookie with X-Rat-Panel", () => {
    expect(authCheck({ cookie: `theme=dark; rat_panel=${TOKEN}`, "x-rat-panel": "1" }, false)).toEqual({ ok: true });
  });

  test("prefers the header token over the cookie token", () => {
    expect(authCheck({ "x-rat-token": "wrong", cookie: `rat_panel=${TOKEN}`, "x-rat-panel": "1" }, false)).toEqual({
      ok: false,
      status: 401,
      error: "Missing or invalid X-Rat-Token.",
    });
  });

  test("returns 401 for a missing or wrong token", () => {
    const missing = { ok: false, status: 401, error: "Missing or invalid X-Rat-Token." } as const;
    expect(authCheck({ "x-rat-panel": "1" }, false)).toEqual(missing);
    expect(authCheck({ "x-rat-token": `${TOKEN}x`, "x-rat-panel": "1" }, false)).toEqual(missing);
    expect(authCheck({ "x-rat-token": "", "x-rat-panel": "1" }, false)).toEqual(missing);
  });

  test("returns 403 when the token is valid but X-Rat-Panel is missing or not '1'", () => {
    const forbidden = { ok: false, status: 403, error: "Missing X-Rat-Panel header." } as const;
    expect(authCheck({ "x-rat-token": TOKEN }, false)).toEqual(forbidden);
    expect(authCheck({ "x-rat-token": TOKEN, "x-rat-panel": "true" }, false)).toEqual(forbidden);
    expect(authCheck({ cookie: `rat_panel=${TOKEN}` }, false)).toEqual(forbidden);
  });

  test("ignores the query token when query tokens are disabled", () => {
    expect(authCheck({}, false, `/api/state?token=${TOKEN}`)).toEqual({
      ok: false,
      status: 401,
      error: "Missing or invalid X-Rat-Token.",
    });
  });

  test("a query token decides alone when query tokens are allowed", () => {
    expect(authCheck({}, true, `/api/events?token=${TOKEN}`)).toEqual({ ok: true });
    expect(authCheck({ "x-rat-token": TOKEN }, true, "/api/events?token=wrong")).toEqual({
      ok: false,
      status: 401,
      error: "Invalid token.",
    });
  });

  test("falls back to header/cookie without requiring X-Rat-Panel when query tokens are allowed", () => {
    expect(authCheck({ "x-rat-token": TOKEN }, true, "/api/events")).toEqual({ ok: true });
    expect(authCheck({ cookie: `rat_panel=${TOKEN}` }, true, "/api/events")).toEqual({ ok: true });
    expect(authCheck({}, true, "/api/events")).toEqual({
      ok: false,
      status: 401,
      error: "Missing or invalid X-Rat-Token.",
    });
  });
});

describe("serveBridgeAsset", () => {
  const index: ResolvedAsset = { mime: "text/html; charset=utf-8", body: new TextEncoder().encode("<h1>rat</h1>") };
  const script: ResolvedAsset = { mime: "text/javascript; charset=utf-8", body: new TextEncoder().encode("ok();") };

  function serve(
    path: string,
    init: RequestInit = {},
    resolveAsset: (requestPath: string) => ResolvedAsset | null = (p) =>
      p === "/" ? index : p === "/app.js" ? script : null,
  ): Response {
    const req = new Request(`${BASE}${path}`, init);
    const url = new URL(req.url);
    return serveBridgeAsset(req, url.pathname, url, TOKEN, resolveAsset);
  }

  function expectHardened(res: Response): void {
    expect(res.headers.get("content-security-policy")).toBe(BRIDGE_CSP_HEADER);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("cache-control")).toBe("no-store");
  }

  test.each(["POST", "PUT", "DELETE"])("rejects %s with 405", async (method) => {
    const res = serve(`/?token=${TOKEN}`, { method });
    expect(res.status).toBe(405);
    expect(await res.text()).toBe("Method Not Allowed");
    expectHardened(res);
  });

  test("answers /favicon.ico with an empty 204", async () => {
    const res = serve("/favicon.ico");
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expectHardened(res);
  });

  test("requires a valid token for the index page", async () => {
    const cases: RequestInit[] = [
      {},
      { headers: { "x-rat-token": "wrong" } },
      { headers: { cookie: "rat_panel=wrong" } },
    ];
    for (const init of cases) {
      const res = serve("/", init);
      expect(res.status).toBe(401);
      expect(await res.text()).toBe("Unauthorized");
      expect(res.headers.get("set-cookie")).toBeNull();
      expectHardened(res);
    }
  });

  test("a wrong query token is not rescued by a valid cookie", () => {
    const res = serve("/?token=wrong", { headers: { cookie: `rat_panel=${TOKEN}` } });
    expect(res.status).toBe(401);
  });

  test.each([
    ["query token", `/?token=${TOKEN}`, {}],
    ["header token", "/", { headers: { "x-rat-token": TOKEN } }],
    ["cookie token", "/", { headers: { cookie: `rat_panel=${TOKEN}` } }],
  ] as const)("serves the index with %s and sets the HttpOnly panel cookie", async (_label, path, init) => {
    const res = serve(path, init);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("set-cookie")).toBe(`rat_panel=${TOKEN}; Path=/; HttpOnly; SameSite=Strict`);
    expectHardened(res);
    expect(await res.text()).toBe("<h1>rat</h1>");
  });

  test("HEAD on the index returns headers without a body", async () => {
    const res = serve(`/?token=${TOKEN}`, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("HttpOnly");
    expect(await res.text()).toBe("");
  });

  test("returns 404 when the index asset is missing", () => {
    const res = serve(`/?token=${TOKEN}`, {}, () => null);
    expect(res.status).toBe(404);
    expectHardened(res);
  });

  test("serves other assets by pathname without setting the cookie", async () => {
    const requested: string[] = [];
    const res = serve("/app.js?v=1", {}, (p) => {
      requested.push(p);
      return p === "/app.js" ? script : null;
    });
    expect(requested).toEqual(["/app.js"]);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(res.headers.get("set-cookie")).toBeNull();
    expectHardened(res);
    expect(await res.text()).toBe("ok();");
  });

  test("HEAD on an asset returns no body and missing assets return 404", async () => {
    const head = serve("/app.js", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");

    const missing = serve("/missing.css");
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("Not Found");
    expectHardened(missing);
  });
});

describe("createBridgeSseResponse", () => {
  test("streams SSE snapshots, deduplicates unchanged signatures, wakes on subscribe, and cleans up on abort", async () => {
    const abort = new AbortController();
    let rev = 1;
    let notify: (() => void) | null = null;
    let unsubscribed = false;
    let syncCount = 0;

    const res = createBridgeSseResponse<{ rev: number }>(
      new Request(`${BASE}/api/events`, { signal: abort.signal }),
      {
        keepaliveMs: 10_000,
        sync: async () => {
          syncCount += 1;
          if (syncCount === 2) throw new Error("transient failure");
        },
        getSnapshot: () => ({ rev }),
        getSignature: (snap) => String(snap.rev),
        getPollMs: () => 5_000,
        subscribe: (fn) => {
          notify = fn;
          return () => {
            unsubscribed = true;
          };
        },
        createDeltaPayload: () => (snap) => ({ deltaRev: snap.rev }),
      },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("connection")).toBe("keep-alive");
    expect(res.headers.get("content-security-policy")).toBe(BRIDGE_CSP_HEADER);
    expect(res.headers.get("cache-control")).toBe("no-store");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    const first = await reader.read();
    expect(decoder.decode(first.value)).toBe('data: {"deltaRev":1}\n\n');

    // Wake with unchanged signature (and transient sync error) -> no duplicate frame.
    notify!();
    await new Promise((r) => setTimeout(r, 10));

    // Change snapshot and wake -> emits new delta frame.
    rev = 2;
    notify!();
    const second = await reader.read();
    expect(decoder.decode(second.value)).toBe('data: {"deltaRev":2}\n\n');

    abort.abort();
    await reader.cancel();
    expect(unsubscribed).toBe(true);
  });

  test("emits keepalive comments on interval", async () => {
    const abort = new AbortController();
    const res = createBridgeSseResponse<{ v: number }>(
      new Request(`${BASE}/api/events`, { signal: abort.signal }),
      {
        keepaliveMs: 15,
        sync: async () => {},
        getSnapshot: () => ({ v: 1 }),
        getSignature: (s) => String(s.v),
        getPollMs: () => 5_000,
        subscribe: () => () => {},
      },
    );

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    while (!chunks.join("").includes(": keepalive\n\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(decoder.decode(value));
    }
    expect(chunks.join("")).toContain('data: {"v":1}\n\n');
    expect(chunks.join("")).toContain(": keepalive\n\n");

    abort.abort();
    await reader.cancel();
  });
});
