import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHome } from "./attachments";
import type { PresetConfig, PresetInfo } from "./service-types";

interface BuiltinPresetDef {
  id: string;
  label: string;
  bin: string;
  args: string[];
}

const BUILTIN_PRESETS: BuiltinPresetDef[] = [
  { id: "agy", label: "Antigravity (agy)", bin: "agy", args: ["acp"] },
  { id: "claude", label: "Claude Code", bin: "claude-agent-acp", args: [] },
  { id: "codex", label: "Codex", bin: "codex-acp", args: [] },
  { id: "pi", label: "Pi", bin: "pi-acp", args: [] },
  { id: "opencode", label: "OpenCode", bin: "opencode", args: ["acp"] },
  { id: "copilot", label: "GitHub Copilot", bin: "copilot", args: ["--acp"] },
  { id: "kiro", label: "Kiro", bin: "kiro-cli", args: ["acp"] },
  { id: "vibe", label: "Mistral Vibe", bin: "vibe-acp", args: [] },
  { id: "cursor", label: "Cursor Agent", bin: "cursor-agent", args: ["acp"] },
  { id: "qwen", label: "Qwen Code", bin: "qwen", args: ["--acp"] },
];

function isExecutable(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function findHostBinary(nameOrPath: string): string | null {
  if (!nameOrPath) return null;
  if (nameOrPath.startsWith("~/")) {
    const expanded = path.join(os.homedir(), nameOrPath.slice(2));
    return isExecutable(expanded) ? expanded : null;
  }
  if (path.isAbsolute(nameOrPath)) {
    return isExecutable(nameOrPath) ? nameOrPath : null;
  }

  const dirs: string[] = [];
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir) dirs.push(dir);
  }
  const home = os.homedir();
  dirs.push(
    path.join(home, ".local", "bin"),
    path.join(home, ".bun", "bin"),
    path.join(home, ".opencode", "bin"),
    path.join(home, ".local", "share", "mise", "shims"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  );

  for (const dir of dirs) {
    const candidate = path.join(dir, nameOrPath);
    if (isExecutable(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function loadCustomPresets(customFile: string): PresetConfig[] {
  const resolved = path.resolve(customFile);
  const raw = fs.readFileSync(resolved, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error(`Presets file ${resolved} must contain a JSON array.`);
  }
  const presets: PresetConfig[] = [];
  const seenIds = new Set<string>();
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`Invalid preset entry in ${resolved}.`);
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id.trim() || rec.id.includes("\0")) {
      throw new Error(`Preset missing string "id" in ${resolved}.`);
    }
    if (seenIds.has(rec.id)) {
      throw new Error(`Duplicate preset id "${rec.id}" in ${resolved}.`);
    }
    seenIds.add(rec.id);
    if (typeof rec.label !== "string" || !rec.label.trim() || rec.label.includes("\0")) {
      throw new Error(`Preset "${rec.id}" missing string "label" in ${resolved}.`);
    }
    if (
      !Array.isArray(rec.command) ||
      rec.command.length === 0 ||
      !rec.command.every((c) => typeof c === "string" && c.length > 0 && !c.includes("\0"))
    ) {
      throw new Error(`Preset "${rec.id}" must have a non-empty string[] "command" in ${resolved}.`);
    }
    const [bin, ...args] = rec.command as string[];
    const preset: PresetConfig = {
      id: rec.id,
      label: rec.label,
      // The owner only runs absolute paths. A binary that is not installed yet
      // is left as written, so one missing agent does not stop the service.
      command: [findHostBinary(bin) ?? bin, ...args],
    };
    if (rec.default_cwd !== undefined) {
      if (
        typeof rec.default_cwd !== "string" ||
        !rec.default_cwd.trim() ||
        rec.default_cwd.includes("\0")
      ) {
        throw new Error(`Preset "${rec.id}" has invalid "default_cwd" in ${resolved}.`);
      }
      preset.default_cwd = expandHome(rec.default_cwd);
    }
    presets.push(preset);
  }
  return presets;
}

export function discoverHostPresets(customFile?: string): PresetConfig[] {
  if (customFile) {
    return loadCustomPresets(customFile);
  }
  const found: PresetConfig[] = [];
  for (const def of BUILTIN_PRESETS) {
    const bin = findHostBinary(def.bin);
    if (bin) {
      found.push({
        id: def.id,
        label: def.label,
        command: [bin, ...def.args],
      });
    }
  }
  return found;
}

export function toPublicPresets(presets: PresetConfig[]): PresetInfo[] {
  return presets.map(({ id, label, default_cwd }) =>
    default_cwd !== undefined ? { id, label, default_cwd } : { id, label },
  );
}
