import type { AttachmentPayload, DraftAttachment } from "./types";

export const MAX_ATTACHMENTS = 8;
export const MAX_TOTAL_ATTACHMENT_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_TEXT_FILE_BYTES = 65_536; // 64 KiB
export const MAX_IMAGE_FILE_BYTES = 1_048_576; // 1 MiB
export const MAX_IMAGE_DIMENSION = 4096;

const TEXT_FILE_PATTERN = /\.(txt|md|csv|json|log)$/i;
const TEXT_ENCODER = new TextEncoder();
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });
const PNG_IHDR_PREFIX = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const BASE64_CHUNK_BYTES = 8192;

function utf8ByteLength(text: string): number {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) {
      return TEXT_ENCODER.encode(text).byteLength;
    }
  }
  return text.length;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_BYTES) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK_BYTES)));
  }
  return btoa(chunks.join(""));
}

export function estimatePayloadBytes(payload: AttachmentPayload): number {
  if (payload.type === "reference") {
    return utf8ByteLength(payload.path);
  }
  if (payload.type === "text") {
    return utf8ByteLength(payload.text);
  }
  // Base64 encoded image: ~3/4 of base64 length
  return Math.ceil((payload.data.length * 3) / 4);
}

export function totalAttachmentBytes(attachments: Pick<DraftAttachment, "sizeBytes">[]): number {
  return attachments.reduce((sum, item) => sum + item.sizeBytes, 0);
}

export function canAddAttachment(
  existing: Pick<DraftAttachment, "sizeBytes">[],
  nextBytes: number,
): { ok: true } | { ok: false; reason: string } {
  if (existing.length >= MAX_ATTACHMENTS) {
    return { ok: false, reason: `Attach at most ${MAX_ATTACHMENTS} items.` };
  }
  if (totalAttachmentBytes(existing) + nextBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
    return { ok: false, reason: "Attachments exceed the 2 MiB total limit." };
  }
  return { ok: true };
}

/**
 * Parses PNG IHDR or JPEG SOF0/SOF1/SOF2 dimensions directly from raw bytes
 * without base64 encode/decode overhead.
 */
export function imageDimensionsFromBytes(bytes: Uint8Array, mime: string): [number, number] | null {
  if (bytes.length > MAX_IMAGE_FILE_BYTES) return null;

  if (mime === "image/png") {
    if (bytes.length < 24) return null;
    for (let i = 0; i < PNG_IHDR_PREFIX.length; i++) {
      if (bytes[i] !== PNG_IHDR_PREFIX[i]) return null;
    }
    const width = (bytes[16]! * 256 + bytes[17]!) * 65536 + (bytes[18]! * 256 + bytes[19]!);
    const height = (bytes[20]! * 256 + bytes[21]!) * 65536 + (bytes[22]! * 256 + bytes[23]!);
    return [width, height];
  }

  if (mime === "image/jpeg" && bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 3 < bytes.length && bytes[i++] === 0xff) {
      while (i < bytes.length && bytes[i] === 0xff) i++;
      if (i >= bytes.length) break;
      const marker = bytes[i++]!;
      if (marker === 0xda || marker === 0xd9) break;
      if (i + 1 >= bytes.length) break;
      const length = (bytes[i]! << 8) | bytes[i + 1]!;
      if (length < 2 || i + length > bytes.length) break;
      if ((marker === 0xc0 || marker === 0xc1 || marker === 0xc2) && length >= 8) {
        const height = (bytes[i + 3]! << 8) | bytes[i + 4]!;
        const width = (bytes[i + 5]! << 8) | bytes[i + 6]!;
        return [width, height];
      }
      i += length;
    }
  }
  return null;
}

/**
 * Parses PNG IHDR or JPEG SOF0/SOF1/SOF2 dimensions from base64 image data.
 * Matches the validation in experiments/kittybrowser/web/rich.js.
 */
export function imageDimensions(data: string, mime: string): [number, number] | null {
  if (data.length > 1_398_104) return null;
  let bytes: string;
  try {
    bytes = atob(data);
  } catch {
    return null;
  }
  if (bytes.length > MAX_IMAGE_FILE_BYTES) return null;
  const byte = (index: number) => bytes.charCodeAt(index);
  const short = (index: number) => byte(index) * 256 + byte(index + 1);

  if (
    mime === "image/png" &&
    bytes.startsWith("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR") &&
    bytes.length >= 24
  ) {
    return [short(16) * 65536 + short(18), short(20) * 65536 + short(22)];
  }
  if (mime === "image/jpeg" && bytes.startsWith("\xff\xd8")) {
    let i = 2;
    while (i + 3 < bytes.length && byte(i++) === 255) {
      while (i < bytes.length && byte(i) === 255) i++;
      if (i >= bytes.length) break;
      const marker = byte(i++);
      if (marker === 218 || marker === 217) break;
      if (i + 1 >= bytes.length) break;
      const length = short(i);
      if (length < 2 || i + length > bytes.length) break;
      if ((marker === 192 || marker === 193 || marker === 194) && length >= 8) {
        return [short(i + 5), short(i + 3)];
      }
      i += length;
    }
  }
  return null;
}

export async function readTextAttachment(file: File): Promise<DraftAttachment> {
  if (file.size > MAX_TEXT_FILE_BYTES || !TEXT_FILE_PATTERN.test(file.name)) {
    throw new Error("Select a UTF-8 text file (.txt, .md, .csv, .json, .log) up to 64 KiB.");
  }
  const buffer = await file.arrayBuffer();
  const text = UTF8_FATAL_DECODER.decode(buffer);
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    label: `Embed: ${file.name}`,
    sizeBytes: buffer.byteLength,
    payload: { type: "text", name: file.name, text },
  };
}

export async function readImageAttachment(file: File): Promise<DraftAttachment> {
  if (file.size > MAX_IMAGE_FILE_BYTES) {
    throw new Error("Select a PNG or JPEG image up to 1 MiB.");
  }
  const blob = new Uint8Array(await file.arrayBuffer());
  // Drops can carry an empty MIME type; sniff the magic bytes so the
  // extension-based classification in classifyAttachmentFile is reachable.
  let mime: "image/png" | "image/jpeg" = file.type.toLowerCase() as "image/png" | "image/jpeg";
  if (mime !== "image/png" && mime !== "image/jpeg") {
    if (blob.length >= 8 && blob[0] === 0x89 && blob[1] === 0x50 && blob[2] === 0x4e && blob[3] === 0x47) {
      mime = "image/png";
    } else if (blob.length >= 2 && blob[0] === 0xff && blob[1] === 0xd8) {
      mime = "image/jpeg";
    } else {
      throw new Error("Select a PNG or JPEG image up to 1 MiB.");
    }
  }
  // Validate dimensions directly on raw bytes before base64 encoding or bitmap decoding.
  const size = imageDimensionsFromBytes(blob, mime);
  if (!size || size.some((v) => v < 1 || v > MAX_IMAGE_DIMENSION)) {
    throw new Error("Select an image up to 4,096 pixels per side.");
  }
  if (typeof createImageBitmap === "function") {
    const decoded = await createImageBitmap(file);
    decoded.close();
  }
  const data = bytesToBase64(blob);
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    label: `Image: ${file.name}`,
    sizeBytes: blob.byteLength,
    payload: { type: "image", mimeType: mime, data },
  };
}
