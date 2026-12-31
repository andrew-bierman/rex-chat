import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  discoverHostPresets,
  findHostBinary,
  loadCustomPresets,
} from "../src/service-presets";

const tempRoot = path.join(os.homedir(), ".cache", "cos-minimax", "tmp");
const cleanups: Array<() => void> = [];
const originalPath = process.env.PATH;

afterEach(() => {
  process.env.PATH = originalPath;
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    cleanup?.();
  }
});

function makeTempDir(prefix: string): string {
  fs.mkdirSync(tempRoot, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tempRoot, `${prefix}-`));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeExecutable(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(filePath, 0o755);
}

describe("findHostBinary", () => {
  test("empty input returns null", () => {
    expect(findHostBinary("")).toBeNull();
  });

  test("PATH lookup selects the first executable regular file", () => {
    const root = makeTempDir("find-host-path");
    const name = `rat-chat-host-${path.basename(root)}`;
    const firstDir = path.join(root, "first");
    const secondDir = path.join(root, "second");

    // Earlier entries that must be skipped: a directory and a non-executable file.
    fs.mkdirSync(path.join(firstDir, name), { recursive: true });
    fs.mkdirSync(path.join(firstDir, "skip"), { recursive: true });
    fs.writeFileSync(path.join(firstDir, "skip", name), "not executable");
    const secondCandidate = path.join(secondDir, name);
    writeExecutable(secondCandidate);

    process.env.PATH = [path.join(firstDir, "skip"), firstDir, secondDir].join(
      path.delimiter,
    );

    expect(findHostBinary(name)).toBe(secondCandidate);
  });

  test("rejects non-executable files and directories on PATH", () => {
    const root = makeTempDir("find-host-reject");
    const name = `rat-chat-noexec-${path.basename(root)}`;
    const nonExecDir = path.join(root, "nonexec");
    const directoryDir = path.join(root, "directory");

    fs.mkdirSync(nonExecDir, { recursive: true });
    fs.writeFileSync(path.join(nonExecDir, name), "#!/bin/sh\nexit 0\n");
    fs.chmodSync(path.join(nonExecDir, name), 0o644);
    fs.mkdirSync(path.join(directoryDir, name), { recursive: true });

    process.env.PATH = [nonExecDir, directoryDir].join(path.delimiter);

    expect(findHostBinary(name)).toBeNull();
  });

  test("absolute paths must be executable files", () => {
    const root = makeTempDir("find-host-absolute");
    const executable = path.join(root, "executable");
    const nonExecutable = path.join(root, "non-executable");
    const directory = path.join(root, "directory");

    writeExecutable(executable);
    fs.writeFileSync(nonExecutable, "plain file");
    fs.chmodSync(nonExecutable, 0o644);
    fs.mkdirSync(directory);

    expect(findHostBinary(executable)).toBe(executable);
    expect(findHostBinary(nonExecutable)).toBeNull();
    expect(findHostBinary(directory)).toBeNull();
    expect(findHostBinary(path.join(root, "missing"))).toBeNull();
  });

  test("a missing ~/ path returns null", () => {
    const name = `rat-chat-missing-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    expect(findHostBinary(`~/${name}`)).toBeNull();
  });
});

describe("discoverHostPresets", () => {
  test("customFile delegates to loadCustomPresets instead of built-ins", () => {
    const root = makeTempDir("discover-custom");
    const customFile = path.join(root, "presets.json");
    fs.writeFileSync(
      customFile,
      JSON.stringify([
        {
          id: "custom-only",
          label: "Custom Only",
          command: ["/bin/sh", "-c", "true"],
          default_cwd: "~/custom-cwd",
        },
      ]),
    );

    const discovered = discoverHostPresets(customFile);

    expect(discovered).toEqual(loadCustomPresets(customFile));
    expect(discovered.map((preset) => preset.id)).toEqual(["custom-only"]);
    expect(discovered.some((preset) => preset.id === "agy")).toBe(false);
    expect(discovered.some((preset) => preset.id === "claude")).toBe(false);
  });

  test("built-in discovery resolves an executable stub on a temporary PATH", () => {
    const root = makeTempDir("discover-builtin");
    const stub = path.join(root, "agy");
    writeExecutable(stub);

    process.env.PATH = root;

    const discovered = discoverHostPresets();
    const agy = discovered.find((preset) => preset.id === "agy");

    // Fallback directories may contribute other presets; the stub must win.
    expect(agy).toEqual({
      id: "agy",
      label: "Antigravity (agy)",
      command: [stub, "acp"],
    });
  });

  test("deduplicates PATH entries, skips non-existent dirs, and preserves precedence in batch discovery", () => {
    const root = makeTempDir("discover-dedup");
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    const missing = path.join(root, "does-not-exist");

    const firstAgy = path.join(first, "agy");
    const secondAgy = path.join(second, "agy");
    const secondCodex = path.join(second, "codex-acp");
    writeExecutable(firstAgy);
    writeExecutable(secondAgy);
    writeExecutable(secondCodex);

    process.env.PATH = [missing, first, first, second, missing, second].join(path.delimiter);

    const discovered = discoverHostPresets();
    expect(discovered.find((preset) => preset.id === "agy")?.command).toEqual([firstAgy, "acp"]);
    expect(discovered.find((preset) => preset.id === "codex")?.command).toEqual([secondCodex]);

    const customFile = path.join(root, "custom.json");
    fs.writeFileSync(
      customFile,
      JSON.stringify([
        { id: "c1", label: "C1", command: ["agy", "acp"] },
        { id: "c2", label: "C2", command: ["codex-acp"] },
        { id: "c3", label: "C3", command: ["missing-agent-bin-xyz"] },
      ]),
    );
    const custom = loadCustomPresets(customFile);
    expect(custom.map((preset) => preset.command)).toEqual([
      [firstAgy, "acp"],
      [secondCodex],
      ["missing-agent-bin-xyz"],
    ]);
  });
});
