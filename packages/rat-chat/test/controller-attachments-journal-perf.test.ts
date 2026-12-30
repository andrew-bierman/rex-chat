import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileUri, toOwnerAttachments } from "../src/attachments";
import { JournalStore, readJournalPane } from "../src/journal";
import type { TurnSnapshot } from "../src/owner";
import type { ChatStateSnapshot } from "../src/server";
import { extractPreview, promptTextError, stateSignature, truncatePreview } from "../src/session-controller";
import { makeTempStateDir } from "./mock-owner";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function makeTurn(overrides: Partial<TurnSnapshot> = {}): TurnSnapshot {
  return {
    id: "t1",
    active: true,
    stopping: false,
    stop_reason: null,
    error: null,
    cursor: 0,
    dropped: false,
    events: [],
    permissions: [],
    ...overrides,
  };
}

function makeState(overrides: Partial<ChatStateSnapshot> = {}): ChatStateSnapshot {
  return {
    session: "acp-1",
    capabilities: {},
    status: "Working…",
    blocked: false,
    history: [],
    pending: null,
    pending_files: 0,
    turn: null,
    offers: [],
    revision: 1,
    submission: null,
    ...overrides,
  };
}

describe("bounded preview & controller hot paths", () => {
  const referenceTruncate = (text: string, maxLen = 120): string => {
    const compact = text.replace(/\s+/g, " ").trim();
    if (compact.length <= maxLen) return compact;
    return compact.slice(0, maxLen - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
  };

  test("truncatePreview matches reference across whitespace runs, exact bounds, and surrogate boundaries", () => {
    const samples = [
      "",
      "   \n\t\r\u00A0\u3000  ",
      "  hello   \n\t  world  ",
      "a".repeat(119),
      "a".repeat(120),
      `${"a".repeat(120)}   `,
      `${"a".repeat(120)}   b`,
      `${"a".repeat(119)}   b`,
      `${"a".repeat(118)}😀z`,
      `${"a".repeat(117)}😀z`,
      `  ${"word ".repeat(500)}`,
    ];
    for (const sample of samples) {
      expect(truncatePreview(sample, 120)).toBe(referenceTruncate(sample, 120));
    }
    expect(truncatePreview("abcdef", 1)).toBe(referenceTruncate("abcdef", 1));
  });

  test("extractPreview stops scanning multi-kilobyte turn events after preview bound", () => {
    const turn = makeTurn({
      events: [
        { kind: "assistant_text", text: "   \n  " },
        { kind: "tool_call", tool_call_id: "1", title: "ignored" },
        { kind: "assistant_text", text: "Hello   from\nstreaming" },
        { kind: "assistant_text", text: `   assistant ${"x".repeat(50_000)}` },
      ],
    });
    const full = `   \n  Hello   from\nstreaming   assistant ${"x".repeat(50_000)}`;
    expect(extractPreview([], turn, null)).toBe(referenceTruncate(full, 120));
    expect(
      extractPreview(
        [{ prompt: "fallback", reply: "" }],
        makeTurn({ events: [{ kind: "assistant_text", text: "   " }] }),
        "  \t ",
      ),
    ).toBe("fallback");
  });

  test("promptTextError enforces UTF-8 byte ceiling across multi-byte text and stateSignature formats offers", () => {
    expect(promptTextError("ok")).toBeNull();
    // 21,845 3-byte chars = 65,535 bytes <= 65,536; 21,846 3-byte chars = 65,538 bytes > 65,536.
    expect(promptTextError("€".repeat(21_845))).toBeNull();
    expect(promptTextError("€".repeat(21_846))).toContain("64 KiB");

    const sig = stateSignature(
      makeState({
        offers: [
          { turn_id: "t1", permission_id: 1, option_id: "allow", label: "Allow", kind: "allow_once", title: "Run" },
          { turn_id: "t1", permission_id: 2, option_id: "deny", label: "Deny", kind: "reject_once", title: "Run" },
        ],
      }),
    );
    expect(sig.endsWith("|t1:1:allow,t1:2:deny")).toBe(true);
  });
});

describe("fileUri lookup table & zero-split journal header scanning", () => {
  test("fileUri fast-path and escape-path match RFC percent-encoding and lone-surrogate guard", () => {
    expect(fileUri("/home/user/Code/rex-chat/src/session-controller.ts")).toBe(
      "file:///home/user/Code/rex-chat/src/session-controller.ts",
    );
    expect(fileUri("/dir with spaces/100%/🚀-notes#1?v=2.md")).toBe(
      "file:///dir%20with%20spaces/100%25/%F0%9F%9A%80-notes%231%3Fv=2.md",
    );
    expect(toOwnerAttachments([{ type: "text", name: "a.txt", text: "bad\uD800surrogate" }])).toEqual({
      ok: false,
      error: "Attachment contains invalid Unicode text.",
    });
  });

  test("readJournalPane and JournalStore parse byte headers cleanly across large UTF-8 turns and retain()", async () => {
    const root = makeTempStateDir("journal-perf");
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const s1 = path.join(root, "s1");
    const s2 = path.join(root, "s2");
    fs.mkdirSync(s1);
    fs.mkdirSync(s2);

    // Multi-byte UTF-8 spanning past the 8 KiB header scratch boundary must not affect readJournalPane.
    const bigEmojiReply = "🚀".repeat(3_000);
    const j1 = ["rat-proof-1", "host-1", "sess:1", "block:pane-42", "acp-1", "prompt-1", bigEmojiReply, ""].join("\0");
    fs.writeFileSync(path.join(s1, "journal"), j1, "utf8");
    expect(readJournalPane(s1)).toBe("block:pane-42");

    // Incomplete header (< 5 NULs) or non-block field 3 returns null.
    fs.writeFileSync(path.join(s2, "journal"), "rat-proof-1\0host\0sess\0block:cut", "utf8");
    expect(readJournalPane(s2)).toBeNull();

    const store = new JournalStore(root);
    const h1 = await store.read("s1");
    expect(h1?.turns).toEqual([{ prompt: "prompt-1", reply: bigEmojiReply }]);
    store.retain(new Set(["s1"]));
    expect((await store.read("s1"))?.turns).toHaveLength(1);
    store.retain(new Set());
  });
});
