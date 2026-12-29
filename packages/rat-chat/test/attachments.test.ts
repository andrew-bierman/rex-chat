import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileUri, readLaunchCwd, toOwnerAttachments } from "../src/attachments";
import { makeTempStateDir } from "./mock-owner";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(): string {
  const dir = makeTempStateDir("att");
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("toOwnerAttachments", () => {
  test("turns a composer file reference into a resource_link with the real size", () => {
    const dir = tempDir();
    const file = path.join(dir, "notes.md");
    fs.writeFileSync(file, "hello");

    expect(toOwnerAttachments([{ type: "reference", path: `  ${file} ` }])).toEqual({
      ok: true,
      attachments: [{ type: "resource_link", uri: `file://${file}`, name: "notes.md", size: 5 }],
    });
  });

  test("expands ~/ in a file reference", () => {
    // Nothing is written to the home directory: a missing file under it shows
    // the path was expanded and looked up, not refused as relative.
    const missing = `~/.rat-att-test-${process.pid}-absent.txt`;
    expect(toOwnerAttachments([{ type: "reference", path: missing }])).toEqual({
      ok: false,
      error: `File reference not found: ${missing}`,
    });
    expect(toOwnerAttachments([{ type: "reference", path: "~" }])).toEqual({
      ok: false,
      error: "File reference is not a file: ~",
    });
  });

  test("rejects references that are relative, missing, or directories", () => {
    const dir = tempDir();
    const cases: Array<[string, string]> = [
      ["notes.md", "File reference must be an absolute path: notes.md"],
      [path.join(dir, "absent.md"), `File reference not found: ${path.join(dir, "absent.md")}`],
      [dir, `File reference is not a file: ${dir}`],
      ["   ", "A file reference needs a path."],
    ];
    for (const [input, error] of cases) {
      expect(toOwnerAttachments([{ type: "reference", path: input }])).toEqual({ ok: false, error });
    }
  });

  test("resolves a relative reference against the base directory", () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(path.join(dir, "src", "main.ts"), "hello");
    fs.writeFileSync(path.join(dir, "notes.md"), "hi");
    const baseDir = path.join(dir, "src");

    const cases: Array<[string, string, string, number]> = [
      ["src/main.ts", dir, path.join(dir, "src", "main.ts"), 5],
      [" ./src/main.ts ", dir, path.join(dir, "src", "main.ts"), 5],
      ["../notes.md", baseDir, path.join(dir, "notes.md"), 2],
      ["../src/./main.ts", baseDir, path.join(dir, "src", "main.ts"), 5],
    ];
    for (const [input, base, file, size] of cases) {
      expect(toOwnerAttachments([{ type: "reference", path: input }], { baseDir: base })).toEqual({
        ok: true,
        attachments: [{ type: "resource_link", uri: `file://${file}`, name: path.basename(file), size }],
      });
    }
  });

  test("an absolute reference ignores the base directory", () => {
    const dir = tempDir();
    const file = path.join(dir, "notes.md");
    fs.writeFileSync(file, "hello");
    expect(toOwnerAttachments([{ type: "reference", path: file }], { baseDir: "/no/such/base" })).toEqual({
      ok: true,
      attachments: [{ type: "resource_link", uri: `file://${file}`, name: "notes.md", size: 5 }],
    });
  });

  test("~/ still means the home directory when a base directory is given", () => {
    const dir = tempDir();
    // The same name exists under a literal "~" in the base directory, so a
    // reference resolved there would be found. Nothing is written to the home directory.
    const name = `.rat-att-test-${process.pid}-home.txt`;
    fs.mkdirSync(path.join(dir, "~"));
    fs.writeFileSync(path.join(dir, "~", name), "hello");
    expect(toOwnerAttachments([{ type: "reference", path: `~/${name}` }], { baseDir: dir })).toEqual({
      ok: false,
      error: `File reference not found: ~/${name}`,
    });
  });

  test("names the path as typed when a relative reference cannot be used", () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, "src"));
    expect(toOwnerAttachments([{ type: "reference", path: "src/absent.ts" }], { baseDir: dir })).toEqual({
      ok: false,
      error: "File reference not found: src/absent.ts",
    });
    expect(toOwnerAttachments([{ type: "reference", path: "src" }], { baseDir: dir })).toEqual({
      ok: false,
      error: "File reference is not a file: src",
    });
    // A base that is itself relative would resolve against the bridge's own directory.
    expect(toOwnerAttachments([{ type: "reference", path: "a.md" }], { baseDir: "rel" })).toEqual({
      ok: false,
      error: "File reference must be an absolute path: a.md",
    });
  });

  test("accepts a file:// URI, decoding its escapes", () => {
    const dir = tempDir();
    const file = path.join(dir, "my notes.md");
    fs.writeFileSync(file, "hello");
    const uri = `file://${dir}/my%20notes.md`;

    expect(toOwnerAttachments([{ type: "reference", path: uri }])).toEqual({
      ok: true,
      attachments: [{ type: "resource_link", uri, name: "my notes.md", size: 5 }],
    });
    expect(toOwnerAttachments([{ type: "reference", path: `file://${dir}/absent.md` }])).toEqual({
      ok: false,
      error: `File reference not found: file://${dir}/absent.md`,
    });
    for (const bad of ["file://other-host/a.md", "file:///a%2Fb.md"]) {
      expect(toOwnerAttachments([{ type: "reference", path: bad }], { baseDir: dir })).toEqual({
        ok: false,
        error: `File reference is not a valid file URI: ${bad}`,
      });
    }
  });

  test("turns composer text into an embedded resource named by its file name", () => {
    expect(toOwnerAttachments([{ type: "text", name: "my notes.md", text: "# hi" }])).toEqual({
      ok: true,
      attachments: [{ type: "resource", uri: "file:///my%20notes.md", text: "# hi" }],
    });
    // A name cannot smuggle in a directory.
    expect(toOwnerAttachments([{ type: "text", name: "../../etc/a.txt", text: "" }])).toEqual({
      ok: true,
      attachments: [{ type: "resource", uri: "file:///a.txt", text: "" }],
    });
    expect(toOwnerAttachments([{ type: "text", name: "..", text: "" }]).ok).toBe(false);
  });

  test("keeps images and owner-shaped items, dropping fields the owner would refuse", () => {
    const result = toOwnerAttachments([
      { type: "image", mimeType: "image/png", data: "AAAA", extra: 1 },
      { type: "resource_link", uri: "file:///a/b.pdf", name: "b.pdf", size: 3, extra: 1 },
      { type: "resource", uri: "file:///a/c.txt", text: "c", extra: 1 },
    ]);
    expect(result).toEqual({
      ok: true,
      attachments: [
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "resource_link", uri: "file:///a/b.pdf", name: "b.pdf", size: 3 },
        { type: "resource", uri: "file:///a/c.txt", text: "c" },
      ],
    });
  });

  test("rejects unknown types and malformed items with a usable message", () => {
    expect(toOwnerAttachments([{ type: "audio", data: "" }])).toEqual({
      ok: false,
      error: "Unsupported attachment type: audio",
    });
    expect(toOwnerAttachments([{}])).toEqual({ ok: false, error: "Unsupported attachment type: (missing)" });
    expect(toOwnerAttachments([null])).toEqual({ ok: false, error: "Invalid attachment item." });
    expect(toOwnerAttachments([{ type: "image", data: 1, mimeType: "image/png" }]).ok).toBe(false);
    expect(toOwnerAttachments([{ type: "resource_link", uri: "file:///a", name: "a", size: -1 }]).ok).toBe(false);
  });
});

describe("readLaunchCwd", () => {
  test("reads the working directory the owner recorded", () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "launch.json"),
      JSON.stringify({ agent: "/usr/bin/agent", args: [], cwd: "/work/project" }),
    );
    expect(readLaunchCwd(dir)).toBe("/work/project");
  });

  test("is undefined when launch.json is missing, corrupt, or has no absolute cwd", () => {
    const dir = tempDir();
    expect(readLaunchCwd(dir)).toBeUndefined();
    for (const content of ["", "{", "null", "[]", "{}", '{"cwd":1}', '{"cwd":""}', '{"cwd":"rel/dir"}']) {
      fs.writeFileSync(path.join(dir, "launch.json"), content);
      expect(readLaunchCwd(dir)).toBeUndefined();
    }
  });
});

describe("fileUri", () => {
  test("escapes everything the owner's URI parser refuses", () => {
    expect(fileUri("/tmp/a b/é#?%.md")).toBe("file:///tmp/a%20b/%C3%A9%23%3F%25.md");
    expect(fileUri("/a/b-c_d.e~f:g@h")).toBe("file:///a/b-c_d.e~f:g@h");
    // Only bytes the owner accepts, percent escapes, and "/" may appear.
    const uri = fileUri("/weird/\"<>[]^`{|}\\ \t.txt");
    expect(uri.slice("file://".length)).toMatch(/^(?:[A-Za-z0-9\-._~:@!$&'()*+,;=/]|%[0-9A-F]{2})+$/);
  });
});
