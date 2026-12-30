import { describe, expect, test } from "bun:test";
import {
  COARSE_POINTER_QUERY,
  hasCommandModifier,
  isPaletteTypingKey,
  NARROW_QUERY,
  paletteLayout,
  readPaletteMedia,
} from "./command-palette-layout";

const DESKTOP = { autoFocusInput: true, sheet: false, showShortcutHints: true };
const COMPACT = { autoFocusInput: false, sheet: true, showShortcutHints: false };

describe("paletteLayout", () => {
  test("keeps the desktop dialog for a wide viewport with a fine pointer", () => {
    expect(paletteLayout({ coarsePointer: false, narrow: false })).toEqual(
      DESKTOP,
    );
  });

  test("uses the sheet for a narrow viewport with a fine pointer", () => {
    expect(paletteLayout({ coarsePointer: false, narrow: true })).toEqual(
      COMPACT,
    );
  });

  test("uses the sheet for a wide viewport with a coarse pointer", () => {
    expect(paletteLayout({ coarsePointer: true, narrow: false })).toEqual(
      COMPACT,
    );
  });

  test("uses the sheet for a narrow viewport with a coarse pointer", () => {
    expect(paletteLayout({ coarsePointer: true, narrow: true })).toEqual(
      COMPACT,
    );
  });
});

describe("readPaletteMedia", () => {
  const hostMatching = (...queries: string[]) => ({
    matchMedia: (query: string) => ({ matches: queries.includes(query) }),
  });

  test("maps each media query to its own flag", () => {
    expect(readPaletteMedia(hostMatching())).toEqual({
      coarsePointer: false,
      narrow: false,
    });
    expect(readPaletteMedia(hostMatching(COARSE_POINTER_QUERY))).toEqual({
      coarsePointer: true,
      narrow: false,
    });
    expect(readPaletteMedia(hostMatching(NARROW_QUERY))).toEqual({
      coarsePointer: false,
      narrow: true,
    });
  });

  test("falls back to the desktop layout when matchMedia is missing", () => {
    expect(paletteLayout(readPaletteMedia({}))).toEqual(DESKTOP);
  });

  test("reads the global window when no host is passed", () => {
    const globals = globalThis as { window?: unknown };
    const hadWindow = "window" in globals;
    const original = globals.window;
    try {
      globals.window = hostMatching(COARSE_POINTER_QUERY, NARROW_QUERY);
      expect(readPaletteMedia()).toEqual({ coarsePointer: true, narrow: true });
      globals.window = undefined;
      expect(paletteLayout(readPaletteMedia())).toEqual(DESKTOP);
    } finally {
      if (hadWindow) globals.window = original;
      else delete globals.window;
    }
  });
});

const press = (key: string, modifiers = {}) => ({
  key,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  ...modifiers,
});

describe("hasCommandModifier", () => {
  test("is false for plain keys, which the focused list keeps to itself", () => {
    expect(hasCommandModifier(press("e"))).toBe(false);
    expect(hasCommandModifier(press("End"))).toBe(false);
    expect(hasCommandModifier(press("ArrowDown"))).toBe(false);
  });

  test("is true for chords, which still reach the window shortcuts", () => {
    expect(hasCommandModifier(press("k", { metaKey: true }))).toBe(true);
    expect(hasCommandModifier(press("p", { ctrlKey: true }))).toBe(true);
    expect(hasCommandModifier(press("ArrowUp", { altKey: true }))).toBe(true);
  });
});

describe("isPaletteTypingKey", () => {
  test("accepts printable characters", () => {
    expect(isPaletteTypingKey(press("e"))).toBe(true);
    expect(isPaletteTypingKey(press("?"))).toBe(true);
  });

  test("ignores navigation keys and modified shortcuts", () => {
    expect(isPaletteTypingKey(press("ArrowDown"))).toBe(false);
    expect(isPaletteTypingKey(press("Enter"))).toBe(false);
    expect(isPaletteTypingKey(press("k", { metaKey: true }))).toBe(false);
    expect(isPaletteTypingKey(press("k", { ctrlKey: true }))).toBe(false);
    expect(isPaletteTypingKey(press("w", { altKey: true }))).toBe(false);
  });
});
