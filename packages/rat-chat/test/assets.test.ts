import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAssetResolver } from "../src/assets";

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

describe("createAssetResolver caching", () => {
  test("caches decoded embedded UTF-8 and base64 assets across requests", () => {
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const resolve = createAssetResolver(undefined, {
      "/index.html": { mime: "text/html; charset=utf-8", content: "<h1>hi</h1>", encoding: "utf8" },
      "/icon.png": { mime: "image/png", content: pngBase64, encoding: "base64" },
    });

    const firstHtml = resolve("/");
    const secondHtml = resolve("/index.html");
    expect(firstHtml).not.toBeNull();
    expect(secondHtml).toBe(firstHtml);
    expect(new TextDecoder().decode(firstHtml!.body)).toBe("<h1>hi</h1>");

    const firstPng = resolve("/icon.png");
    const secondPng = resolve("/icon.png");
    expect(firstPng).not.toBeNull();
    expect(secondPng).toBe(firstPng);
    expect(Array.from(firstPng!.body)).toEqual([0x89, 0x50, 0x4e, 0x47]);

    expect(resolve("/missing.js")).toBeNull();
  });

  test("caches unchanged disk assets by (realPath, mtimeMs, size) and invalidates on edits or deletion", () => {
    const root = makeTempDir("rat-assets-cache-");
    const dist = path.join(root, "dist");
    fs.mkdirSync(dist, { recursive: true });
    const jsFile = path.join(dist, "bundle.js");
    fs.writeFileSync(jsFile, "console.log('v1');", "utf8");

    const resolve = createAssetResolver(dist, {});
    const first = resolve("/bundle.js");
    const second = resolve("/bundle.js");
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(new TextDecoder().decode(first!.body)).toBe("console.log('v1');");

    // Mutate file content & size -> must invalidate and serve fresh bytes.
    fs.writeFileSync(jsFile, "console.log('version-2-updated');", "utf8");
    const updated = resolve("/bundle.js");
    expect(updated).not.toBeNull();
    expect(updated).not.toBe(first);
    expect(new TextDecoder().decode(updated!.body)).toBe("console.log('version-2-updated');");

    // Delete file -> must invalidate and return null.
    fs.unlinkSync(jsFile);
    expect(resolve("/bundle.js")).toBeNull();
  });
});
