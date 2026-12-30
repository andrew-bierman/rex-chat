import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  authorizeBearer,
  defaultServiceConfigPath,
  formatHostUrl,
  formatPairingUri,
  loadOrCreateServiceConfig,
  rotateServiceToken,
  timingSafeEqualStr,
  watchServiceToken,
} from "../src/service-auth";
import { makeTempStateDir } from "./mock-owner";

const cleanups: Array<() => void> = [];
const originalXdgDataHome = process.env.XDG_DATA_HOME;

function makeTempDir(prefix: string): string {
  const dir = makeTempStateDir(prefix);
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => {
  if (originalXdgDataHome === undefined) {
    delete process.env.XDG_DATA_HOME;
  } else {
    process.env.XDG_DATA_HOME = originalXdgDataHome;
  }
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe("defaultServiceConfigPath", () => {
  test("uses XDG_DATA_HOME when set", () => {
    const customDataHome = makeTempDir("sa-xdg");
    process.env.XDG_DATA_HOME = customDataHome;
    expect(defaultServiceConfigPath()).toBe(path.join(customDataHome, "rat-chat", "service.json"));
  });

  test("falls back to ~/.local/share when XDG_DATA_HOME is unset or empty", () => {
    const expected = path.join(os.homedir(), ".local", "share", "rat-chat", "service.json");

    delete process.env.XDG_DATA_HOME;
    expect(defaultServiceConfigPath()).toBe(expected);

    process.env.XDG_DATA_HOME = "";
    expect(defaultServiceConfigPath()).toBe(expected);
  });
});

describe("loadOrCreateServiceConfig & rotateServiceToken", () => {
  test("creates nested directories, persists UUID host_id and 64-char hex token atomically with 0600 mode", () => {
    const root = makeTempDir("sa-create");
    const nestedDir = path.join(root, "a", "b");
    const configPath = path.join(nestedDir, "service.json");

    const created = loadOrCreateServiceConfig(configPath);
    expect(created.configPath).toBe(path.resolve(configPath));
    expect(created.host_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(created.token).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.readdirSync(nestedDir)).toEqual(["service.json"]);

    const raw = fs.readFileSync(configPath, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(JSON.parse(raw)).toEqual({
      host_id: created.host_id,
      token: created.token,
    });

    if (process.platform !== "win32") {
      expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(nestedDir).mode & 0o077).toBe(0);
    }

    const inodeBefore = fs.statSync(configPath).ino;
    const loadedAgain = loadOrCreateServiceConfig(configPath);
    expect(loadedAgain).toEqual(created);
    expect(fs.statSync(configPath).ino).toBe(inodeBefore);
  });

  test("resolves relative config paths to an absolute configPath", () => {
    const root = makeTempDir("sa-rel");
    const absPath = path.join(root, "service.json");
    const relPath = path.relative(process.cwd(), absPath);

    const cfg = loadOrCreateServiceConfig(relPath);
    expect(cfg.configPath).toBe(absPath);
    expect(fs.existsSync(absPath)).toBe(true);
  });

  test("uses defaultServiceConfigPath when called without arguments", () => {
    const xdgDir = makeTempDir("sa-default");
    process.env.XDG_DATA_HOME = xdgDir;

    const created = loadOrCreateServiceConfig();
    expect(created.configPath).toBe(path.join(xdgDir, "rat-chat", "service.json"));

    const rotated = rotateServiceToken();
    expect(rotated.configPath).toBe(created.configPath);
    expect(rotated.host_id).toBe(created.host_id);
    expect(rotated.token).not.toBe(created.token);
  });

  test("tightens overly permissive file permissions to 0600 when reading an existing config", () => {
    if (process.platform === "win32") return;
    const dir = makeTempDir("sa-chmod");
    const configPath = path.join(dir, "service.json");
    const validToken = "a".repeat(16);
    fs.writeFileSync(
      configPath,
      JSON.stringify({ host_id: "host-boundary", token: validToken }),
      "utf8",
    );
    fs.chmodSync(configPath, 0o644);
    expect(fs.statSync(configPath).mode & 0o777).toBe(0o644);

    const loaded = loadOrCreateServiceConfig(configPath);
    expect(loaded).toEqual({
      host_id: "host-boundary",
      token: validToken,
      configPath,
    });
    expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
  });

  test("rejects damaged or schema-invalid config files without overwriting them", () => {
    const dir = makeTempDir("sa-invalid");
    const cases: Array<{ name: string; content: string }> = [
      { name: "malformed-json", content: "{not-valid-json" },
      { name: "json-null", content: "null" },
      { name: "json-array", content: "[]" },
      { name: "json-string", content: '"hello"' },
      { name: "json-number", content: "42" },
      { name: "missing-host-id", content: JSON.stringify({ token: "a".repeat(32) }) },
      { name: "non-string-host-id", content: JSON.stringify({ host_id: 123, token: "a".repeat(32) }) },
      { name: "empty-host-id", content: JSON.stringify({ host_id: "", token: "a".repeat(32) }) },
      { name: "whitespace-host-id", content: JSON.stringify({ host_id: " \t\n ", token: "a".repeat(32) }) },
      { name: "missing-token", content: JSON.stringify({ host_id: "host-1" }) },
      { name: "non-string-token", content: JSON.stringify({ host_id: "host-1", token: 1234567890123456 }) },
      { name: "short-token-15", content: JSON.stringify({ host_id: "host-1", token: "a".repeat(15) }) },
      { name: "whitespace-token", content: JSON.stringify({ host_id: "host-1", token: " ".repeat(24) }) },
      { name: "leading-space-token", content: JSON.stringify({ host_id: "host-1", token: ` ${"a".repeat(16)}` }) },
      { name: "trailing-newline-token", content: JSON.stringify({ host_id: "host-1", token: `${"a".repeat(16)}\n` }) },
    ];

    for (const tc of cases) {
      const cfgPath = path.join(dir, `${tc.name}.json`);
      fs.writeFileSync(cfgPath, tc.content, "utf8");
      expect(() => loadOrCreateServiceConfig(cfgPath)).toThrow(/not a valid rat-service config/);
      expect(() => rotateServiceToken(cfgPath)).toThrow(/not a valid rat-service config/);
      // Existing damaged file must remain untouched so clients are never silently unpaired.
      expect(fs.readFileSync(cfgPath, "utf8")).toBe(tc.content);
    }
  });

  test("propagates non-ENOENT filesystem errors instead of masking them", () => {
    const dir = makeTempDir("sa-fserr");

    // Passing a directory path triggers EISDIR on readFileSync.
    const asDir = path.join(dir, "config-dir");
    fs.mkdirSync(asDir);
    try {
      loadOrCreateServiceConfig(asDir);
      expect.unreachable("Expected EISDIR");
    } catch (err) {
      expect((err as NodeJS.ErrnoException).code).toBe("EISDIR");
    }

    // Passing a child path under a regular file triggers ENOTDIR on readFileSync.
    const regularFile = path.join(dir, "not-a-dir");
    fs.writeFileSync(regularFile, "plain", "utf8");
    const underFile = path.join(regularFile, "service.json");
    try {
      loadOrCreateServiceConfig(underFile);
      expect.unreachable("Expected ENOTDIR");
    } catch (err) {
      expect((err as NodeJS.ErrnoException).code).toBe("ENOTDIR");
    }
  });

  test("rotateServiceToken creates config when absent and rotates atomically preserving host_id", () => {
    const dir = makeTempDir("sa-rotate");
    const configPath = path.join(dir, "service.json");

    const first = rotateServiceToken(configPath);
    expect(first.host_id.length).toBeGreaterThan(10);
    expect(first.token).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.readdirSync(dir)).toEqual(["service.json"]);

    const inode1 = fs.statSync(configPath).ino;
    const second = rotateServiceToken(configPath);
    expect(second.host_id).toBe(first.host_id);
    expect(second.token).toMatch(/^[0-9a-f]{64}$/);
    expect(second.token).not.toBe(first.token);
    expect(fs.readdirSync(dir)).toEqual(["service.json"]);

    if (process.platform !== "win32") {
      expect(fs.statSync(configPath).ino).not.toBe(inode1);
      expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
    }

    const third = rotateServiceToken(configPath);
    expect(third.host_id).toBe(first.host_id);
    expect(third.token).not.toBe(second.token);
    expect(third.token).not.toBe(first.token);
    expect(loadOrCreateServiceConfig(configPath)).toEqual(third);
  });
});

describe("watchServiceToken", () => {
  test("returns initialToken when file is missing and picks up the token once created", () => {
    const dir = makeTempDir("sa-watch-init");
    const cfgPath = path.join(dir, "service.json");
    const readToken = watchServiceToken(cfgPath, "initial-fallback-token");

    expect(readToken()).toBe("initial-fallback-token");

    const created = loadOrCreateServiceConfig(cfgPath);
    expect(readToken()).toBe(created.token);
  });

  test("syncs on first read when disk token differs from initialToken", () => {
    const dir = makeTempDir("sa-watch-sync");
    const cfgPath = path.join(dir, "service.json");
    const created = loadOrCreateServiceConfig(cfgPath);

    const readToken = watchServiceToken(cfgPath, "stale-initial-token");
    expect(readToken()).toBe(created.token);
    expect(readToken()).toBe(created.token);
  });

  test("follows atomic rotation, in-place updates, and survives corruption/deletion with recovery", () => {
    const dir = makeTempDir("sa-watch-live");
    const cfgPath = path.join(dir, "service.json");
    const initial = loadOrCreateServiceConfig(cfgPath);
    const readToken = watchServiceToken(cfgPath, initial.token);

    expect(readToken()).toBe(initial.token);

    // Atomic rotation replaces inode and updates token immediately.
    const rotated = rotateServiceToken(cfgPath);
    expect(readToken()).toBe(rotated.token);

    // In-place overwrite with different size/mtime is detected.
    const manualToken = "manual-token-0123456789abcdef";
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ host_id: initial.host_id, token: manualToken }),
      "utf8",
    );
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(cfgPath, future, future);
    expect(readToken()).toBe(manualToken);

    // Corrupt JSON keeps last good token.
    fs.writeFileSync(cfgPath, "{broken", "utf8");
    expect(readToken()).toBe(manualToken);

    // Schema-invalid JSON keeps last good token.
    fs.writeFileSync(cfgPath, JSON.stringify({ host_id: initial.host_id, token: "short" }), "utf8");
    expect(readToken()).toBe(manualToken);

    // Missing file keeps last good token.
    fs.rmSync(cfgPath);
    expect(readToken()).toBe(manualToken);

    // Recreating a valid file resumes tracking.
    const recovered = loadOrCreateServiceConfig(cfgPath);
    expect(readToken()).toBe(recovered.token);
  });
});

describe("timingSafeEqualStr", () => {
  test("matches equal ASCII, empty, UTF-8, and NUL-containing strings", () => {
    expect(timingSafeEqualStr("", "")).toBe(true);
    expect(timingSafeEqualStr("secret-token-123", "secret-token-123")).toBe(true);
    expect(timingSafeEqualStr("tökén-🔑-日本語", "tökén-🔑-日本語")).toBe(true);
    expect(timingSafeEqualStr("a\0b\0c", "a\0b\0c")).toBe(true);
  });

  test("rejects mismatched lengths, positions, casing, and NUL differences", () => {
    expect(timingSafeEqualStr("", "a")).toBe(false);
    expect(timingSafeEqualStr("a", "")).toBe(false);
    expect(timingSafeEqualStr("abcdef", "abcde")).toBe(false);
    expect(timingSafeEqualStr("abcde", "abcdef")).toBe(false);
    expect(timingSafeEqualStr("abcdef", "Xbcdef")).toBe(false);
    expect(timingSafeEqualStr("abcdef", "abcXef")).toBe(false);
    expect(timingSafeEqualStr("abcdef", "abcdeX")).toBe(false);
    expect(timingSafeEqualStr("Token", "token")).toBe(false);
    expect(timingSafeEqualStr("a\0b", "a\0c")).toBe(false);
    expect(timingSafeEqualStr("a\0", "a")).toBe(false);
  });

  test("handles UTF-8 byte-length differences without throwing", () => {
    // Same JS string length (2), different UTF-8 byte lengths (2 vs 3).
    expect("aa".length).toBe("éa".length);
    expect(timingSafeEqualStr("aa", "éa")).toBe(false);
    expect(timingSafeEqualStr("éa", "aa")).toBe(false);

    // Different JS string lengths (3 vs 2), same UTF-8 byte length (3).
    expect(Buffer.byteLength("aaa", "utf8")).toBe(Buffer.byteLength("éa", "utf8"));
    expect(timingSafeEqualStr("aaa", "éa")).toBe(false);

    // Same UTF-8 byte length (2), different characters.
    expect(timingSafeEqualStr("é", "è")).toBe(false);
  });
});

describe("authorizeBearer", () => {
  const expectedToken = "0123456789abcdef0123456789abcdef";

  test("rejects missing, empty, or cookie-only headers with 401", () => {
    expect(authorizeBearer(new Request("http://127.0.0.1/v1/health"), expectedToken)).toEqual({
      ok: false,
      status: 401,
      error: "Missing Authorization header.",
    });

    expect(
      authorizeBearer(
        new Request("http://127.0.0.1/v1/health", { headers: { Authorization: "" } }),
        expectedToken,
      ),
    ).toEqual({
      ok: false,
      status: 401,
      error: "Missing Authorization header.",
    });

    // Cookie credentials must not satisfy Bearer auth.
    expect(
      authorizeBearer(
        new Request("http://127.0.0.1/v1/health", {
          headers: { Cookie: `token=${expectedToken}; session=${expectedToken}` },
        }),
        expectedToken,
      ),
    ).toEqual({
      ok: false,
      status: 401,
      error: "Missing Authorization header.",
    });
  });

  test("rejects non-Bearer or malformed Authorization schemes with 401", () => {
    const malformedHeaders = [
      `Basic ${expectedToken}`,
      `Token ${expectedToken}`,
      `Digest username="rat"`,
      expectedToken,
      "Bearer",
      `Bearer${expectedToken}`,
      `X-Bearer ${expectedToken}`,
    ];

    for (const header of malformedHeaders) {
      expect(
        authorizeBearer(
          new Request("http://127.0.0.1/v1/health", { headers: { Authorization: header } }),
          expectedToken,
        ),
      ).toEqual({
        ok: false,
        status: 401,
        error: "Expected Authorization: Bearer <token>.",
      });
    }
  });

  test("rejects whitespace-only Bearer values even if expectedToken is empty", () => {
    // Standard Fetch Request trims trailing OWS on header values ("Bearer   " -> "Bearer").
    const fetchReq = new Request("http://127.0.0.1/v1/health", {
      headers: { Authorization: "Bearer   " },
    });
    const fetchResult = authorizeBearer(fetchReq, expectedToken);
    expect(fetchResult.ok).toBe(false);
    if (!fetchResult.ok) {
      expect(fetchResult.status).toBe(401);
    }

    // Synthetic untrimmed header exercises the `!provided` guard directly.
    const untrimmedReq = {
      headers: { get: (name: string) => (name.toLowerCase() === "authorization" ? "Bearer   " : null) },
    } as unknown as Request;
    expect(authorizeBearer(untrimmedReq, expectedToken)).toEqual({
      ok: false,
      status: 401,
      error: "Invalid Bearer token.",
    });
    expect(authorizeBearer(untrimmedReq, "")).toEqual({
      ok: false,
      status: 401,
      error: "Invalid Bearer token.",
    });
  });

  test("rejects wrong tokens with 401 Invalid Bearer token", () => {
    const invalidTokens = [
      "f".repeat(expectedToken.length),
      `${expectedToken}x`,
      expectedToken.slice(0, -1),
      expectedToken.toUpperCase(),
      `${expectedToken} extra`,
    ];

    for (const candidate of invalidTokens) {
      expect(
        authorizeBearer(
          new Request("http://127.0.0.1/v1/health", {
            headers: { Authorization: `Bearer ${candidate}` },
          }),
          expectedToken,
        ),
      ).toEqual({
        ok: false,
        status: 401,
        error: "Invalid Bearer token.",
      });
    }
  });

  test("accepts valid Bearer token case-insensitively with flexible whitespace", () => {
    const validHeaders = [
      `Bearer ${expectedToken}`,
      `bearer ${expectedToken}`,
      `BEARER ${expectedToken}`,
      `BeArEr ${expectedToken}`,
      `Bearer    ${expectedToken}`,
      `Bearer\t${expectedToken}`,
      `Bearer ${expectedToken}   `,
    ];

    for (const header of validHeaders) {
      expect(
        authorizeBearer(
          new Request("http://127.0.0.1/v1/health", { headers: { authorization: header } }),
          expectedToken,
        ),
      ).toEqual({ ok: true });
    }

    expect(
      authorizeBearer(
        new Request("http://127.0.0.1/v1/health", {
          headers: { AUTHORIZATION: `Bearer ${expectedToken}` },
        }),
        expectedToken,
      ),
    ).toEqual({ ok: true });

    const regexMetaToken = "a+b*c?d[e](f)^$";
    expect(
      authorizeBearer(
        new Request("http://127.0.0.1/v1/health", {
          headers: { Authorization: `Bearer ${regexMetaToken}` },
        }),
        regexMetaToken,
      ),
    ).toEqual({ ok: true });
  });
});

describe("formatHostUrl", () => {
  test("formats IPv4 addresses and hostnames without brackets", () => {
    expect(formatHostUrl("127.0.0.1", 8787)).toBe("http://127.0.0.1:8787");
    expect(formatHostUrl("0.0.0.0", 0)).toBe("http://0.0.0.0:0");
    expect(formatHostUrl("localhost", 3000)).toBe("http://localhost:3000");
    expect(formatHostUrl("mac.tailnet.ts.net", 8443)).toBe("http://mac.tailnet.ts.net:8443");
  });

  test("brackets bare IPv6 literals and preserves already-bracketed IPv6 literals", () => {
    expect(formatHostUrl("::1", 8787)).toBe("http://[::1]:8787");
    expect(formatHostUrl("::", 8787)).toBe("http://[::]:8787");
    expect(formatHostUrl("fe80::1", 9000)).toBe("http://[fe80::1]:9000");
    expect(formatHostUrl("2001:db8::42", 8080)).toBe("http://[2001:db8::42]:8080");
    expect(formatHostUrl("[::1]", 8787)).toBe("http://[::1]:8787");
    expect(formatHostUrl("[2001:db8::1]", 443)).toBe("http://[2001:db8::1]:443");
  });
});

describe("formatPairingUri", () => {
  test("strips trailing slashes and percent-encodes URL and token cleanly", () => {
    expect(formatPairingUri("https://mac.tailnet.ts.net", "plain-token")).toBe(
      "canal://connect?url=https%3A%2F%2Fmac.tailnet.ts.net&token=plain-token",
    );
    expect(formatPairingUri("https://mac.tailnet.ts.net/", "plain-token")).toBe(
      "canal://connect?url=https%3A%2F%2Fmac.tailnet.ts.net&token=plain-token",
    );
    expect(formatPairingUri("http://127.0.0.1:8787///", "tok+1/2=3&4?5#6%7 8")).toBe(
      `canal://connect?url=${encodeURIComponent("http://127.0.0.1:8787")}&token=${encodeURIComponent("tok+1/2=3&4?5#6%7 8")}`,
    );

    const ipv6Uri = formatPairingUri("http://[::1]:8787/prefix//", "tok/+=&?");
    const parsed = new URL(ipv6Uri);
    expect(parsed.protocol).toBe("canal:");
    expect(parsed.hostname).toBe("connect");
    expect(parsed.searchParams.get("url")).toBe("http://[::1]:8787/prefix");
    expect(parsed.searchParams.get("token")).toBe("tok/+=&?");
  });
});
