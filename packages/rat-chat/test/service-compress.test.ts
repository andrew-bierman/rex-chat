import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { ChatStateSnapshot } from "../src/server";
import { startChatService, type ChatService } from "../src/service";
import { acceptsGzip, compressResponse, MIN_COMPRESS_BYTES } from "../src/service-compress";
import { makeTempStateDir, startMockOwner } from "./mock-owner";

const TOKEN = "compress-test-token-1234567890";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function request(acceptEncoding?: string): Request {
  return new Request("http://x/", { headers: acceptEncoding ? { "Accept-Encoding": acceptEncoding } : {} });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

describe("acceptsGzip", () => {
  test.each([
    [null, false],
    ["", false],
    ["gzip", true],
    ["br;q=1.0, GZIP;q=0.8, *;q=0.1", true],
    ["x-gzip", true],
    ["*", true],
    ["br, deflate", false],
    ["identity", false],
    ["gzip;q=0", false],
    ["gzip; q=0.000", false],
    ["*, gzip;q=0", false],
    ["gzip, *;q=0", true],
    ["*;q=0", false],
    ["gzip;q=nonsense", false],
  ])("%p is %p", (header, expected) => {
    expect(acceptsGzip(header)).toBe(expected);
  });
});

describe("compressResponse", () => {
  const large = { text: "The quick brown fox — naïve 🦊. ".repeat(500) };

  test("compresses a large body and keeps its status, headers and text", async () => {
    const res = await compressResponse(request("gzip"), json(large, 202));
    expect(res.status).toBe(202);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("vary")).toBe("Accept-Encoding");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const packed = Buffer.from(await res.arrayBuffer());
    expect(packed.byteLength).toBeLessThan(JSON.stringify(large).length / 5);
    expect(JSON.parse(zlib.gunzipSync(packed).toString("utf8"))).toEqual(large);
  });

  test("leaves the body alone when the client does not accept gzip", async () => {
    const res = await compressResponse(request(), json(large));
    expect(res.headers.get("content-encoding")).toBeNull();
    // A cache must still know that another client may get a different body.
    expect(res.headers.get("vary")).toBe("Accept-Encoding");
    expect(await res.json()).toEqual(large);
  });

  test("leaves a small body alone", async () => {
    const small = { text: "a".repeat(MIN_COMPRESS_BYTES - 20) };
    const res = await compressResponse(request("gzip"), json(small));
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(await res.json()).toEqual(small);
  });

  test("passes an event stream through as the same object", async () => {
    const stream = new Response("data: {}\n\n", { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
    expect(await compressResponse(request("gzip"), stream)).toBe(stream);
  });
});

describe("rat-service", () => {
  const turns = Array.from({ length: 200 }, (_, i) => ({
    prompt: `Question ${i}`,
    reply: `Answer ${i}: check the retry loop in client.ts, then run the tests again.`,
  }));

  async function start(): Promise<ChatService> {
    const sessionsDir = makeTempStateDir("compress");
    cleanups.push(() => fs.rmSync(sessionsDir, { recursive: true, force: true }));
    const owner = await startMockOwner();
    cleanups.push(() => owner.close());
    for (const turn of turns) owner.addHistory(turn);
    fs.symlinkSync(owner.stateDir, path.join(sessionsDir, "chat-1"));
    const svc = await startChatService({ port: 0, token: TOKEN, hostId: "host", sessionsDir });
    cleanups.push(() => svc.stop());
    return svc;
  }

  function get(svc: ChatService, path: string, acceptEncoding: string, signal?: AbortSignal): Promise<Response> {
    return fetch(`${svc.url}${path}`, {
      headers: { Authorization: `Bearer ${TOKEN}`, "Accept-Encoding": acceptEncoding },
      // Look at the bytes on the wire instead of what fetch makes of them.
      decompress: false,
      signal,
    });
  }

  test("sends the same state, compressed or not", async () => {
    const svc = await start();
    const plain = await get(svc, "/v1/sessions/chat-1/state", "identity");
    expect(plain.headers.get("content-encoding")).toBeNull();
    const plainBytes = Buffer.from(await plain.arrayBuffer());
    expect(plain.headers.get("content-length")).toBe(String(plainBytes.byteLength));

    const packed = await get(svc, "/v1/sessions/chat-1/state", "gzip");
    expect(packed.headers.get("content-encoding")).toBe("gzip");
    const packedBytes = Buffer.from(await packed.arrayBuffer());
    expect(packed.headers.get("content-length")).toBe(String(packedBytes.byteLength));
    expect(packedBytes.byteLength).toBeLessThan(plainBytes.byteLength / 3);

    const state = JSON.parse(zlib.gunzipSync(packedBytes).toString("utf8")) as ChatStateSnapshot;
    expect(state).toEqual(JSON.parse(plainBytes.toString("utf8")));
    expect(state.history).toHaveLength(turns.length);
  });

  test("never compresses an event stream", async () => {
    const svc = await start();
    const abort = new AbortController();
    const res = await get(svc, "/v1/sessions/chat-1/events", "gzip", abort.signal);
    expect(res.headers.get("content-encoding")).toBeNull();
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toStartWith("event: state\ndata: {");
    abort.abort();
  });
});
