import { describe, expect, test } from "bun:test";
import {
  DEFAULT_TURN_WINDOW,
  TURN_WINDOW_STEP,
  computeTurnWindow,
  expandWindowForPosition,
  nextTurnWindowSize,
} from "./turn-window";

describe("turn-window", () => {
  test("returns all items (preserving array reference) when within window, non-positive, or search is active", () => {
    const items = [1, 2, 3, 4, 5];
    const within = computeTurnWindow(items, 10, false);
    expect(within).toEqual({
      visibleItems: [1, 2, 3, 4, 5],
      hiddenCount: 0,
      startIndex: 0,
    });
    expect(within.visibleItems).toBe(items);

    expect(computeTurnWindow(items, 5, false).visibleItems).toBe(items);
    expect(computeTurnWindow(items, 0, false).visibleItems).toBe(items);
    expect(computeTurnWindow(items, -5, false).visibleItems).toBe(items);

    const searchSlice = computeTurnWindow(items, 2, true);
    expect(searchSlice).toEqual({
      visibleItems: [1, 2, 3, 4, 5],
      hiddenCount: 0,
      startIndex: 0,
    });
    expect(searchSlice.visibleItems).toBe(items);

    expect(computeTurnWindow([], DEFAULT_TURN_WINDOW, false)).toEqual({
      visibleItems: [],
      hiddenCount: 0,
      startIndex: 0,
    });
  });

  test("slices to the trailing window when exceeding windowSize", () => {
    const items = Array.from({ length: 100 }, (_, i) => i);
    const slice = computeTurnWindow(items, 40, false);
    expect(slice.hiddenCount).toBe(60);
    expect(slice.startIndex).toBe(60);
    expect(slice.visibleItems.length).toBe(40);
    expect(slice.visibleItems[0]).toBe(60);
    expect(slice.visibleItems[39]).toBe(99);

    const single = computeTurnWindow(items, 1, false);
    expect(single).toEqual({
      visibleItems: [99],
      hiddenCount: 99,
      startIndex: 99,
    });
  });

  test("expandWindowForPosition grows window to include earlier focused turn and guards bounds", () => {
    expect(expandWindowForPosition(100, 40, 80)).toBe(40);
    expect(expandWindowForPosition(100, 40, 60)).toBe(40);
    expect(expandWindowForPosition(100, 40, 59)).toBe(41);
    expect(expandWindowForPosition(100, 40, 0)).toBe(100);
    expect(expandWindowForPosition(100, 40, -1)).toBe(40);
    expect(expandWindowForPosition(100, 40, 150)).toBe(40);
    expect(expandWindowForPosition(25, 40, 0)).toBe(40);
    expect(expandWindowForPosition(0, 40, 0)).toBe(40);
  });

  test("nextTurnWindowSize steps, applies default step, clamps negative/zero inputs, and caps at totalCount", () => {
    expect(nextTurnWindowSize(40, 100, 40)).toBe(80);
    expect(nextTurnWindowSize(80, 100, 40)).toBe(100);
    expect(nextTurnWindowSize(0, 100)).toBe(TURN_WINDOW_STEP);
    expect(nextTurnWindowSize(-10, 100, 20)).toBe(20);
    expect(nextTurnWindowSize(40, 100, 0)).toBe(41);
    expect(nextTurnWindowSize(40, 100, -5)).toBe(41);
    expect(nextTurnWindowSize(40, 0, 40)).toBe(0);
    expect(nextTurnWindowSize(120, 100, 40)).toBe(100);
  });
});
