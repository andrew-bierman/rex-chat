import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAssetResolver, mimeForPath } from "../src/assets";
import { canPushSnapshot, parseRequestUrl } from "../src/http";
import {
  authorizeBearer,
  formatHostUrl,
  formatPairingUri,
  loadOrCreateServiceConfig,
  rotateServiceToken,
  timingSafeEqualStr,
  watchServiceToken,
} from "../src/service-auth";
import { loadCustomPresets, toPublicPresets } from "../src/service-presets";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("assets resolver security & MIME types", () => {
  test("mimeForPath resolves known extensions case-insensitively and defaults to octet-stream", () => {
    expect(mimeForPath("/index.HTML")).toBe("text/html; charset=utf-8");
    expect(mimeForPath("/app.mjs")).toBe("text/javascript; charset=utf-8");
    expect(mimeForPath("/logo.svg")).toBe("image/svg+xml");
    expect(mimeForPath("/font.woff2")).toBe("font/woff2");
    expect(mimeForPath("/archive.bin")).toBe("application/octet-stream");
  });

  test("serves files from webDistDir and blocks traversal, backslashes, NUL bytes, directories, and symlink escapes", () => {
    const root = makeTempDir("rat-assets-");
    const dist = path.join(root, "dist");
    fs.mkdirSync(path.join(dist, "nested"), { recursive: true });
    fs.writeFileSync(path.join(dist, "index.html"), "<h1>ok</h1>", "utf8");
    fs.writeFileSync(path.join(dist, "nested", "app.js"), "console.log(1);", "utf8");

    const secretPath = path.join(root, "secret.txt");
    fs.writeFileSync(secretPath, "top-secret", "utf8");
    fs.symlinkSync(secretPath, path.join(dist, "leak.txt"));
    fs.symlinkSync(path.join(dist, "nested", "app.js"), path.join(dist, "inside-link.js"));

    const resolve = createAssetResolver(dist);

    const index = resolve("/");
    expect(index?.mime).toBe("text/html; charset=utf-8");
    expect(new TextDecoder().decode(index?.body)).toBe("<h1>ok</h1>");

    const insideLink = resolve("/inside-link.js");
    expect(insideLink?.mime).toBe("text/javascript; charset=utf-8");
    expect(new TextDecoder().decode(insideLink?.body)).toBe("console.log(1);");

    expect(resolve("/../secret.txt")).toBeNull();
    expect(resolve("/nested/../../secret.txt")).toBeNull();
    expect(resolve("/nested\\app.js")).toBeNull();
    expect(resolve("/index.html\0.png")).toBeNull();
    expect(resolve("index.html")).toBeNull();
    expect(resolve("/nested")).toBeNull();
    expect(resolve("/leak.txt")).toBeNull();
  });

  test("falls back to placeholder HTML for / when dist directory is absent", () => {
    const missingDist = path.join(makeTempDir("rat-assets-missing-"), "nope");
    const resolve = createAssetResolver(missingDist);
    const rootAsset = resolve("/");
    expect(rootAsset?.mime).toBe("text/html; charset=utf-8");
    expect(new TextDecoder().decode(rootAsset?.body)).toContain("Rat Chat Web UI not built yet.");
    expect(resolve("/missing.js")).toBeNull();
  });
});

describe("service-auth edge cases", () => {
  test("rejects whitespace-only host_id or padded/whitespace-only token in service config", () => {
    const dir = makeTempDir("rat-auth-");
    const emptyHostPath = path.join(dir, "empty-host.json");
    fs.writeFileSync(
      emptyHostPath,
      JSON.stringify({ host_id: "   ", token: "a".repeat(32) }),
      "utf8",
    );
    expect(() => loadOrCreateServiceConfig(emptyHostPath)).toThrow(/not a valid rat-service config/);

    const spaceTokenPath = path.join(dir, "space-token.json");
    fs.writeFileSync(
      spaceTokenPath,
      JSON.stringify({ host_id: "host-1", token: " ".repeat(24) }),
      "utf8",
    );
    expect(() => loadOrCreateServiceConfig(spaceTokenPath)).toThrow(/not a valid rat-service config/);

    const paddedTokenPath = path.join(dir, "padded-token.json");
    fs.writeFileSync(
      paddedTokenPath,
      JSON.stringify({ host_id: "host-1", token: ` ${"b".repeat(32)} ` }),
      "utf8",
    );
    expect(() => loadOrCreateServiceConfig(paddedTokenPath)).toThrow(/not a valid rat-service config/);
  });

  test("authorizeBearer enforces scheme, case-insensitive Bearer prefix, and constant-time match", () => {
    const token = "0123456789abcdef0123456789abcdef";
    expect(authorizeBearer(new Request("http://127.0.0.1/"), token).ok).toBe(false);
    expect(
      authorizeBearer(new Request("http://127.0.0.1/", { headers: { authorization: `Basic ${token}` } }), token).ok,
    ).toBe(false);
    expect(
      authorizeBearer(new Request("http://127.0.0.1/", { headers: { authorization: "Bearer   " } }), token).ok,
    ).toBe(false);
    expect(
      authorizeBearer(new Request("http://127.0.0.1/", { headers: { authorization: `Bearer ${token}x` } }), token).ok,
    ).toBe(false);
    expect(
      authorizeBearer(new Request("http://127.0.0.1/", { headers: { authorization: `bearer  ${token} ` } }), token).ok,
    ).toBe(true);
    expect(timingSafeEqualStr("abc", "abcd")).toBe(false);
    expect(timingSafeEqualStr("abc", "abc")).toBe(true);
  });

  test("watchServiceToken follows rotation and retains last good token on corrupt/missing file", () => {
    const dir = makeTempDir("rat-watch-");
    const cfgPath = path.join(dir, "service.json");
    const initial = loadOrCreateServiceConfig(cfgPath);
    const readToken = watchServiceToken(cfgPath, initial.token);
    expect(readToken()).toBe(initial.token);

    const rotated = rotateServiceToken(cfgPath);
    expect(rotated.host_id).toBe(initial.host_id);
    expect(rotated.token).not.toBe(initial.token);
    expect(readToken()).toBe(rotated.token);

    fs.writeFileSync(cfgPath, "{corrupt", "utf8");
    expect(readToken()).toBe(rotated.token);

    fs.rmSync(cfgPath);
    expect(readToken()).toBe(rotated.token);
  });

  test("formatHostUrl brackets bare IPv6 literals and formatPairingUri trims trailing slashes", () => {
    expect(formatHostUrl("127.0.0.1", 8787)).toBe("http://127.0.0.1:8787");
    expect(formatHostUrl("::1", 8787)).toBe("http://[::1]:8787");
    expect(formatHostUrl("[::1]", 8787)).toBe("http://[::1]:8787");
    expect(formatPairingUri("http://127.0.0.1:8787///", "tok+1/2")).toBe(
      "canal://connect?url=http%3A%2F%2F127.0.0.1%3A8787&token=tok%2B1%2F2",
    );
  });
});

describe("http helpers & custom presets validation", () => {
  test("parseRequestUrl handles valid and malformed URLs and canPushSnapshot respects desiredSize", () => {
    const ok = parseRequestUrl(new Request("http://127.0.0.1:8080/api/state?x=1"));
    expect(ok?.pathname).toBe("/api/state");
    expect(parseRequestUrl({ url: "http://[::bad" } as Request)).toBeNull();

    expect(canPushSnapshot({ desiredSize: null } as ReadableStreamDefaultController<Uint8Array>)).toBe(true);
    expect(canPushSnapshot({ desiredSize: 1 } as ReadableStreamDefaultController<Uint8Array>)).toBe(true);
    expect(canPushSnapshot({ desiredSize: 0 } as ReadableStreamDefaultController<Uint8Array>)).toBe(false);
    expect(canPushSnapshot({ desiredSize: -5 } as ReadableStreamDefaultController<Uint8Array>)).toBe(false);
  });

  test("loadCustomPresets validates schema and toPublicPresets omits command", () => {
    const dir = makeTempDir("rat-presets-");
    const nonArray = path.join(dir, "non-array.json");
    fs.writeFileSync(nonArray, JSON.stringify({ id: "x" }), "utf8");
    expect(() => loadCustomPresets(nonArray)).toThrow(/JSON array/);

    const emptyCommand = path.join(dir, "empty-cmd.json");
    fs.writeFileSync(
      emptyCommand,
      JSON.stringify([{ id: "a", label: "A", command: [] }]),
      "utf8",
    );
    expect(() => loadCustomPresets(emptyCommand)).toThrow(/non-empty string\[\] "command"/);

    const valid = path.join(dir, "valid.json");
    fs.writeFileSync(
      valid,
      JSON.stringify([{ id: "demo", label: "Demo", command: ["/bin/echo", "hi"], default_cwd: "~/proj" }]),
      "utf8",
    );
    const loaded = loadCustomPresets(valid);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.default_cwd).toBe(path.join(os.homedir(), "proj"));
    expect(toPublicPresets(loaded)).toEqual([
      { id: "demo", label: "Demo", default_cwd: path.join(os.homedir(), "proj") },
    ]);

    const duplicateIds = path.join(dir, "dup-ids.json");
    fs.writeFileSync(
      duplicateIds,
      JSON.stringify([
        { id: "dup", label: "First", command: ["/bin/echo"] },
        { id: "dup", label: "Second", command: ["/bin/echo"] },
      ]),
      "utf8",
    );
    expect(() => loadCustomPresets(duplicateIds)).toThrow(/Duplicate preset id "dup"/);

    const blankId = path.join(dir, "blank-id.json");
    fs.writeFileSync(
      blankId,
      JSON.stringify([{ id: "   ", label: "Blank", command: ["/bin/echo"] }]),
      "utf8",
    );
    expect(() => loadCustomPresets(blankId)).toThrow(/missing string "id"/);

    const nulCmd = path.join(dir, "nul-cmd.json");
    fs.writeFileSync(
      nulCmd,
      JSON.stringify([{ id: "a", label: "A", command: ["/bin/echo\0bad"] }]),
      "utf8",
    );
    expect(() => loadCustomPresets(nulCmd)).toThrow(/non-empty string\[\] "command"/);

    const badCwdType = path.join(dir, "bad-cwd-type.json");
    fs.writeFileSync(
      badCwdType,
      JSON.stringify([{ id: "a", label: "A", command: ["/bin/echo"], default_cwd: 123 }]),
      "utf8",
    );
    expect(() => loadCustomPresets(badCwdType)).toThrow(/invalid "default_cwd"/);

    const blankCwd = path.join(dir, "blank-cwd.json");
    fs.writeFileSync(
      blankCwd,
      JSON.stringify([{ id: "a", label: "A", command: ["/bin/echo"], default_cwd: "   " }]),
      "utf8",
    );
    expect(() => loadCustomPresets(blankCwd)).toThrow(/invalid "default_cwd"/);
  });
});
