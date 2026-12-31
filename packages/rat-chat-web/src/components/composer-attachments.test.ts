import type { Capabilities, DraftAttachment } from "@/api/types";
import { describe, expect, test } from "bun:test";
import {
  classifyAttachmentFile,
  extractPastedImageFiles,
  formatDraftSizeHint,
  hasClipboardTextItem,
  stageFilesBatch,
} from "./composer-attachments";

const ALL_CAPS: Capabilities = {
  resourceLink: true,
  embeddedContext: true,
  image: true,
};

function makeItem(name: string, sizeBytes: number): DraftAttachment {
  return {
    id: `id-${name}`,
    label: name,
    sizeBytes,
    payload: { type: "reference", path: name },
  };
}

describe("composer-attachments", () => {
  test("classifyAttachmentFile respects file type, extension, and agent capabilities", () => {
    expect(classifyAttachmentFile({ name: "shot.png", type: "image/png" }, ALL_CAPS)).toBe("image");
    expect(classifyAttachmentFile({ name: "photo.jpg", type: "" }, ALL_CAPS)).toBe("image");
    expect(classifyAttachmentFile({ name: "notes.md", type: "text/markdown" }, ALL_CAPS)).toBe("text");
    expect(classifyAttachmentFile({ name: "data.json", type: "" }, ALL_CAPS)).toBe("text");
    expect(classifyAttachmentFile({ name: "archive.zip", type: "application/zip" }, ALL_CAPS)).toBeNull();

    expect(
      classifyAttachmentFile({ name: "shot.png", type: "image/png" }, { ...ALL_CAPS, image: false }),
    ).toBeNull();
    expect(
      classifyAttachmentFile({ name: "notes.md", type: "text/plain" }, { ...ALL_CAPS, embeddedContext: false }),
    ).toBeNull();
  });

  test("extractPastedImageFiles returns only PNG/JPEG file items, by identity", () => {
    const pngFile = new File([new Uint8Array([1, 2, 3])], "clip.png", { type: "image/png" });
    const items = [
      { kind: "string", type: "text/plain", getAsFile: () => null },
      { kind: "file", type: "image/gif", getAsFile: () => new File([], "a.gif", { type: "image/gif" }) },
      { kind: "file", type: "image/png", getAsFile: () => pngFile },
    ];
    const result = extractPastedImageFiles(items);
    expect(result).toHaveLength(1);
    expect(result[0]).toBe(pngFile);
    expect(extractPastedImageFiles([])).toEqual([]);
    expect(extractPastedImageFiles(null)).toEqual([]);
  });

  test("hasClipboardTextItem detects text items for paste handling", () => {
    expect(
      hasClipboardTextItem([{ kind: "string", type: "text/plain", getAsFile: () => null }]),
    ).toBe(true);
    expect(
      hasClipboardTextItem([{ kind: "file", type: "image/png", getAsFile: () => null }]),
    ).toBe(false);
    expect(hasClipboardTextItem(null)).toBe(false);
  });

  test("formatDraftSizeHint stays hidden for short prompts and formats longer drafts cleanly", () => {
    expect(formatDraftSizeHint("")).toBeNull();
    expect(formatDraftSizeHint("short prompt")).toBeNull();
    expect(formatDraftSizeHint("a".repeat(200))).toBe("~50 tok · 200 chars");
    expect(formatDraftSizeHint("a".repeat(4800))).toBe("~1.2k tok · 4,800 chars");
  });

  test("stageFilesBatch continues past bad files and preserves notices", async () => {
    const added: DraftAttachment[] = [];
    const notices: string[] = [];
    const files = [
      new File([], "bad.zip", { type: "application/zip" }),
      new File([], "ok.txt", { type: "text/plain" }),
      new File([], "boom.txt", { type: "text/plain" }),
      new File([], "ok2.md", { type: "text/markdown" }),
    ];
    await stageFilesBatch(
      files,
      {
        caps: ALL_CAPS,
        existing: [],
        readTextAttachment: async (f) => {
          if (f.name === "boom.txt") throw new Error("oversize");
          return makeItem(f.name, 10);
        },
        readImageAttachment: async () => {
          throw new Error("unexpected image read");
        },
        onAdd: (item) => added.push(item),
        onNotice: (msg) => notices.push(msg),
      },
    );
    expect(added.map((a) => a.label)).toEqual(["ok.txt", "ok2.md"]);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('Unsupported file "bad.zip"');
    expect(notices[0]).toContain("oversize");
  });

  test("stageFilesBatch enforces caps against the live staged list", async () => {
    const added: DraftAttachment[] = [];
    const notices: string[] = [];
    const files = [new File([], "a.txt"), new File([], "b.txt"), new File([], "c.txt")];
    await stageFilesBatch(
      files,
      {
        caps: ALL_CAPS,
        existing: Array.from({ length: 7 }, () => ({ sizeBytes: 10 })),
        readTextAttachment: async (f) => makeItem(f.name, 10),
        readImageAttachment: async () => {
          throw new Error("unexpected");
        },
        onAdd: (item) => added.push(item),
        onNotice: (msg) => notices.push(msg),
      },
    );
    // Only one slot remains; the rest are skipped with a notice, not added.
    expect(added).toHaveLength(1);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("at most 8");
  });

  test("stageFilesBatch clears the notice only when every file stages", async () => {
    const notices: string[] = [];
    await stageFilesBatch([new File([], "ok.txt")], {
      caps: ALL_CAPS,
      existing: [],
      readTextAttachment: async (f) => makeItem(f.name, 10),
      readImageAttachment: async () => {
        throw new Error("unexpected");
      },
      onAdd: () => {},
      onNotice: (msg) => notices.push(msg),
    });
    expect(notices).toEqual([""]);
  });
});
