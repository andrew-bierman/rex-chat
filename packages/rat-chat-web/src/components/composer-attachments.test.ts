import type { Capabilities } from "@/api/types";
import { describe, expect, test } from "bun:test";
import {
  classifyAttachmentFile,
  extractPastedImageFiles,
  formatDraftSizeHint,
} from "./composer-attachments";

const ALL_CAPS: Capabilities = {
  resourceLink: true,
  embeddedContext: true,
  image: true,
};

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

  test("extractPastedImageFiles returns only PNG/JPEG file items and ignores plain text", () => {
    const pngFile = new File([new Uint8Array([1, 2, 3])], "clip.png", { type: "image/png" });
    const items = [
      { kind: "string", type: "text/plain", getAsFile: () => null },
      { kind: "file", type: "image/gif", getAsFile: () => new File([], "a.gif", { type: "image/gif" }) },
      { kind: "file", type: "image/png", getAsFile: () => pngFile },
    ];
    expect(extractPastedImageFiles(items)).toEqual([pngFile]);
    expect(extractPastedImageFiles([])).toEqual([]);
    expect(extractPastedImageFiles(null)).toEqual([]);
  });

  test("formatDraftSizeHint stays hidden for short prompts and formats longer drafts cleanly", () => {
    expect(formatDraftSizeHint("")).toBeNull();
    expect(formatDraftSizeHint("short prompt")).toBeNull();
    expect(formatDraftSizeHint("a".repeat(200))).toBe("~50 tok · 200 chars");
    expect(formatDraftSizeHint("a".repeat(4800))).toBe("~1.2k tok · 4,800 chars");
  });
});
