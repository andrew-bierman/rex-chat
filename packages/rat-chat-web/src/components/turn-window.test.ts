import { describe, expect, test } from "bun:test";
import {
  DEFAULT_TURN_WINDOW,
  TURN_WINDOW_STEP,
  computeTurnWindow,
  expandWindowForPosition,
  nextTurnWindowSize,
} from "./turn-window";

describe("turn-window", () => {
  test("exports positive default window and step constants", () => {
    expect(DEFAULT_TURN_WINDOW).toBe(40);
    expect(TURN_WINDOW_STEP).toBe(40);
  });

  test("returns all items when within window or search is active", () => {
    const items = [1, 2, 3, 4, 5];
    expect(computeTurnWindow(items, 10, false)).toEqual({
      visibleItems: [1, 2, 3, 4, 5],
      hiddenCount: 0,
      startIndex: 0,
    });
    const searchSlice = computeTurnWindow(items, 2, true);
    expect(searchSlice).toEqual({
      visibleItems: [1, 2, 3, 4, 5],
      hiddenCount: 0,
      startIndex: 0,
    });
    expect(searchSlice.visibleItems).toBe(items);
  });

  test("handles empty arrays, zero/negative windowSize, and exact boundaries", () => {
    expect(computeTurnWindow([], 40, false)).toEqual({
      visibleItems: [],
      hiddenCount: 0,
      startIndex: 0,
    });
    expect(computeTurnWindow([], 0, true)).toEqual({
      visibleItems: [],
      hiddenCount: 0,
      startIndex: 0,
    });

    const items = Object.freeze([{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }]);

    expect(computeTurnWindow(items, 0, false)).toEqual({
      visibleItems: items,
      hiddenCount: 0,
      startIndex: 0,
    });
    expect(computeTurnWindow(items, -10, false)).toEqual({
      visibleItems: items,
      hiddenCount: 0,
      startIndex: 0,
    });
    expect(computeTurnWindow(items, 4, false)).toEqual({
      visibleItems: items,
      hiddenCount: 0,
      startIndex: 0,
    });

    const oneHidden = computeTurnWindow(items, 3, false);
    expect(oneHidden.hiddenCount).toBe(1);
    expect(oneHidden.startIndex).toBe(1);
    expect(oneHidden.visibleItems).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(oneHidden.visibleItems[0]).toBe(items[1]);

    const tailOne = computeTurnWindow(items, 1, false);
    expect(tailOne).toEqual({
      visibleItems: [{ id: 3 }],
      hiddenCount: 3,
      startIndex: 3,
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
    expect(slice.hiddenCount + slice.visibleItems.length).toBe(items.length);
  });

  test("expandWindowForPosition grows window to include earlier focused turn", () => {
    expect(expandWindowForPosition(100, 40, 80)).toBe(40);
    expect(expandWindowForPosition(100, 40, 60)).toBe(40);
    expect(expandWindowForPosition(100, 40, 59)).toBe(41);
    expect(expandWindowForPosition(100, 40, 0)).toBe(100);
    expect(expandWindowForPosition(100, 40, -1)).toBe(40);
  });

  test("expandWindowForPosition handles empty totals, out-of-range targets, and zero currentWindow", () => {
    expect(expandWindowForPosition(0, 40, 0)).toBe(40);
    expect(expandWindowForPosition(25, 40, 0)).toBe(40);
    expect(expandWindowForPosition(40, 40, 0)).toBe(40);
    expect(expandWindowForPosition(100, 40, 100)).toBe(40);
    expect(expandWindowForPosition(100, 40, 150)).toBe(40);
    expect(expandWindowForPosition(100, 40, -50)).toBe(40);
    expect(expandWindowForPosition(10, 0, 7)).toBe(3);

    const items = Array.from({ length: 100 }, (_, i) => i);
    const expanded = expandWindowForPosition(items.length, 40, 12);
    const slice = computeTurnWindow(items, expanded, false);
    expect(slice.startIndex).toBe(12);
    expect(slice.visibleItems[0]).toBe(12);
  });

  test("nextTurnWindowSize steps and clamps to totalCount", () => {
    expect(nextTurnWindowSize(40, 100, 40)).toBe(80);
    expect(nextTurnWindowSize(80, 100, 40)).toBe(100);
  });

  test("nextTurnWindowSize uses default step and guards negative/zero inputs", () => {
    expect(nextTurnWindowSize(20, 100)).toBe(20 + TURN_WINDOW_STEP);
    expect(nextTurnWindowSize(100, 100)).toBe(100);
    expect(nextTurnWindowSize(120, 100)).toBe(100);
    expect(nextTurnWindowSize(-15, 100, 25)).toBe(25);
    expect(nextTurnWindowSize(40, 100, 0)).toBe(41);
    expect(nextTurnWindowSize(40, 100, -10)).toBe(41);
    expect(nextTurnWindowSize(0, 0, 40)).toBe(0);
  });
});
