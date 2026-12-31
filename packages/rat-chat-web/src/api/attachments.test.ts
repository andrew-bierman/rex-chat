import { describe, expect, it } from "bun:test";
import {
  canAddAttachment,
  estimatePayloadBytes,
  imageDimensions,
  imageDimensionsFromBytes,
  MAX_ATTACHMENTS,
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_FILE_BYTES,
  MAX_TEXT_FILE_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
  readImageAttachment,
  readTextAttachment,
} from "./attachments";

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x00, // width placeholder
    0x00, 0x00, 0x00, 0x00, // height placeholder
  ]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

function jpegSof(marker: number, width: number, height: number): Uint8Array {
  const bytes = new Uint8Array([
    0xff, 0xd8,
    0xff, marker, 0x00, 0x08, 0x08,
    0x00, 0x00, // height placeholder
    0x00, 0x00, // width placeholder
    0x00, // final byte of the 8-byte SOF segment
  ]);
  const view = new DataView(bytes.buffer);
  view.setUint16(7, height, false);
  view.setUint16(9, width, false);
  return bytes;
}

function fileFromBytes(bytes: Uint8Array, name: string, type: string): File {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new File([copy.buffer], name, { type });
}

describe("attachment limits and image validation", () => {
  it("enforces at most 8 attachments", () => {
    const eightItems = Array.from({ length: MAX_ATTACHMENTS }, () => ({
      sizeBytes: 100,
    }));
    const res = canAddAttachment(eightItems, 100);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toContain("8");
    }
  });

  it("enforces the 2 MiB total attachment byte limit", () => {
    const existing = [{ sizeBytes: MAX_TOTAL_ATTACHMENT_BYTES - 512 }];
    expect(canAddAttachment(existing, 512).ok).toBe(true);
    const over = canAddAttachment(existing, 513);
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.reason).toContain("2 MiB");
    }
  });

  it("estimates payload byte sizes accurately", () => {
    expect(estimatePayloadBytes({ type: "reference", path: "src/app.ts" })).toBe(10);
    expect(
      estimatePayloadBytes({ type: "text", name: "a.txt", text: "hello" }),
    ).toBe(5);
    expect(
      estimatePayloadBytes({ type: "image", mimeType: "image/png", data: "AAAA" }),
    ).toBe(3);
  });

  it("parses valid PNG IHDR dimensions and rejects malformed data", () => {
    // Minimal 1x1 PNG header + IHDR chunk (24 bytes)
    const bytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x20, // width = 32
      0x00, 0x00, 0x00, 0x10, // height = 16
    ]);
    const b64 = btoa(String.fromCharCode(...bytes));
    expect(imageDimensions(b64, "image/png")).toEqual([32, 16]);
    expect(imageDimensions("not-base64!!!", "image/png")).toBeNull();
  });

  it("parses valid JPEG SOF0 and SOF2 dimensions", () => {
    expect(imageDimensions(base64(jpegSof(0xc0, 32, 16)), "image/jpeg")).toEqual([32, 16]);
    expect(imageDimensions(base64(jpegSof(0xc2, 640, 480)), "image/jpeg")).toEqual([640, 480]);
  });

  it("rejects malformed or truncated JPEG data and mismatched MIME types", () => {
    const valid = jpegSof(0xc0, 32, 16);
    const truncated = valid.slice(0, 9);
    expect(imageDimensions(base64(truncated), "image/jpeg")).toBeNull();
    expect(imageDimensions(base64(new Uint8Array([0xff, 0xd8])), "image/jpeg")).toBeNull();
    expect(imageDimensions(base64(valid), "image/png")).toBeNull();
    expect(imageDimensions(base64(pngHeader(32, 16)), "image/jpeg")).toBeNull();
  });

  it("rejects text attachments with wrong extension, oversized content, or invalid UTF-8", async () => {
    await expect(
      readTextAttachment(fileFromBytes(new Uint8Array([0x68, 0x69]), "notes.pdf", "text/plain")),
    ).rejects.toThrow("UTF-8 text file");

    const oversized = new Uint8Array(MAX_TEXT_FILE_BYTES + 1).fill(0x61);
    await expect(
      readTextAttachment(fileFromBytes(oversized, "big.txt", "text/plain")),
    ).rejects.toThrow("up to 64 KiB");

    await expect(
      readTextAttachment(fileFromBytes(new Uint8Array([0xff, 0xfe]), "invalid.txt", "text/plain")),
    ).rejects.toThrow();
  });

  it("accepts a small valid UTF-8 text file and a file exactly at the size limit", async () => {
    const small = await readTextAttachment(
      fileFromBytes(new TextEncoder().encode("héllo\n"), "notes.md", "text/markdown"),
    );
    expect(small.payload).toEqual({ type: "text", name: "notes.md", text: "héllo\n" });
    expect(small.sizeBytes).toBe(7);
    expect(small.label).toBe("Embed: notes.md");

    const atLimit = new Uint8Array(MAX_TEXT_FILE_BYTES).fill(0x61);
    const exact = await readTextAttachment(
      fileFromBytes(atLimit, "limit.txt", "text/plain"),
    );
    expect(exact.sizeBytes).toBe(MAX_TEXT_FILE_BYTES);
  });

  it("sniffs PNG/JPEG magic bytes when the MIME type is empty (drops)", async () => {
    const png = await readImageAttachment(fileFromBytes(pngHeader(32, 16), "photo.png", ""));
    expect(png.payload).toMatchObject({ type: "image", mimeType: "image/png" });
    const jpeg = await readImageAttachment(fileFromBytes(jpegSof(0xc0, 32, 16), "photo.jpg", ""));
    expect(jpeg.payload).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    await expect(
      readImageAttachment(fileFromBytes(new Uint8Array([1, 2, 3]), "photo.png", "")),
    ).rejects.toThrow("PNG or JPEG");
  });

  it("rejects image attachments with wrong MIME, oversized files, malformed data, or dimensions above 4096px", async () => {
    // A mismatched declared type is resolved by magic bytes, not rejected.
    const sniffed = await readImageAttachment(fileFromBytes(pngHeader(32, 16), "image.png", "image/gif"));
    expect(sniffed.payload).toMatchObject({ type: "image", mimeType: "image/png" });

    const oversized = new Uint8Array(MAX_IMAGE_FILE_BYTES + 1);
    await expect(
      readImageAttachment(fileFromBytes(oversized, "big.png", "image/png")),
    ).rejects.toThrow("up to 1 MiB");

    await expect(
      readImageAttachment(fileFromBytes(new Uint8Array([1, 2, 3]), "bad.png", "image/png")),
    ).rejects.toThrow("4,096 pixels");

    await expect(
      readImageAttachment(
        fileFromBytes(pngHeader(MAX_IMAGE_DIMENSION + 1, 16), "wide.png", "image/png"),
      ),
    ).rejects.toThrow("4,096 pixels");

    await expect(
      readImageAttachment(
        fileFromBytes(pngHeader(16, MAX_IMAGE_DIMENSION + 1), "tall.png", "image/png"),
      ),
    ).rejects.toThrow("4,096 pixels");
  });

  it("parses PNG and JPEG dimensions directly from raw bytes and handles multi-byte UTF-8 sizes", async () => {
    expect(imageDimensionsFromBytes(pngHeader(128, 64), "image/png")).toEqual([128, 64]);
    expect(imageDimensionsFromBytes(jpegSof(0xc0, 800, 600), "image/jpeg")).toEqual([800, 600]);
    expect(imageDimensionsFromBytes(jpegSof(0xc2, 1024, 768), "image/jpeg")).toEqual([1024, 768]);
    expect(imageDimensionsFromBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xc0]), "image/jpeg")).toBeNull();
    expect(imageDimensionsFromBytes(new Uint8Array(MAX_IMAGE_FILE_BYTES + 1), "image/png")).toBeNull();

    // Multi-byte UTF-8 strings fall back from ASCII fast path cleanly.
    expect(estimatePayloadBytes({ type: "reference", path: "café/résumé.ts" })).toBe(17);
    expect(estimatePayloadBytes({ type: "text", name: "a.txt", text: "🚀 hi" })).toBe(7);

    const png = pngHeader(32, 16);
    const attached = await readImageAttachment(fileFromBytes(png, "shot.png", "image/png"));
    expect(attached.sizeBytes).toBe(png.byteLength);
    expect(attached.payload).toEqual({
      type: "image",
      mimeType: "image/png",
      data: base64(png),
    });
  });
});
