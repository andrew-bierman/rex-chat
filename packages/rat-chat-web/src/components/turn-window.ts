export const DEFAULT_TURN_WINDOW = 40;
export const TURN_WINDOW_STEP = 40;

export interface TurnWindowSlice<T> {
  visibleItems: readonly T[];
  hiddenCount: number;
  startIndex: number;
}

/**
 * Slices a turn list to the most recent `windowSize` items unless search is active
 * or the list is already within the window. Keeps DOM size bounded for long sessions.
 */
export function computeTurnWindow<T>(
  items: readonly T[],
  windowSize: number,
  searchActive: boolean,
): TurnWindowSlice<T> {
  if (searchActive || windowSize <= 0 || items.length <= windowSize) {
    return {
      visibleItems: items,
      hiddenCount: 0,
      startIndex: 0,
    };
  }
  const startIndex = items.length - windowSize;
  return {
    visibleItems: items.slice(startIndex),
    hiddenCount: startIndex,
    startIndex,
  };
}

/**
 * Expands `currentWindow` if `targetPosition` (0-based index into `items`) falls
 * before the currently visible tail window.
 */
export function expandWindowForPosition(
  totalCount: number,
  currentWindow: number,
  targetPosition: number,
): number {
  if (targetPosition < 0 || totalCount <= currentWindow) {
    return currentWindow;
  }
  const needed = totalCount - targetPosition;
  return Math.max(currentWindow, needed);
}

/**
 * Advances the window size by `step`, clamped to `totalCount`.
 */
export function nextTurnWindowSize(
  currentWindow: number,
  totalCount: number,
  step = TURN_WINDOW_STEP,
): number {
  return Math.min(totalCount, Math.max(0, currentWindow) + Math.max(1, step));
}
