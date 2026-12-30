/** Complement of Tailwind's `sm` breakpoint (`width >= 40rem`). */
export const NARROW_QUERY = "(width < 40rem)";
export const COARSE_POINTER_QUERY = "(pointer: coarse)";

export interface PaletteMedia {
  coarsePointer: boolean;
  narrow: boolean;
}

export interface PaletteLayout {
  /** Focus the filter input on open. On touch devices this raises the keyboard over the list. */
  autoFocusInput: boolean;
  /** Present as a full-width bottom sheet instead of a centered dialog. */
  sheet: boolean;
  /** Show the `kbd` shortcut next to each command. */
  showShortcutHints: boolean;
}

interface MediaHost {
  matchMedia?: (query: string) => { matches: boolean };
}

export function paletteLayout({
  coarsePointer,
  narrow,
}: PaletteMedia): PaletteLayout {
  const compact = coarsePointer || narrow;
  return {
    autoFocusInput: !compact,
    sheet: compact,
    showShortcutHints: !compact,
  };
}

/** Falls back to the desktop layout when `matchMedia` is unavailable. */
export function readPaletteMedia(
  host: MediaHost | undefined = globalThis.window,
): PaletteMedia {
  if (typeof host?.matchMedia !== "function") {
    return { coarsePointer: false, narrow: false };
  }
  return {
    coarsePointer: host.matchMedia(COARSE_POINTER_QUERY).matches,
    narrow: host.matchMedia(NARROW_QUERY).matches,
  };
}

interface KeyPress {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}

/**
 * True when Cmd, Ctrl or Alt is held. These chords (Cmd/Ctrl+K,
 * Cmd/Ctrl+Shift+P) keep reaching the window-level handlers, as they do from
 * the filter input. Shift alone only changes the character typed.
 */
export function hasCommandModifier(event: Omit<KeyPress, "key">): boolean {
  return event.metaKey || event.ctrlKey || event.altKey;
}

/**
 * True for keys that type a character. When the filter input is not focused on
 * open, these move focus to it so a physical keyboard can still type to filter.
 */
export function isPaletteTypingKey(event: KeyPress): boolean {
  return event.key.length === 1 && !hasCommandModifier(event);
}
