import { describe, expect, test } from "bun:test";
import {
  computeTurnWindow,
  expandWindowForPosition,
  nextTurnWindowSize,
} from "./turn-window";

describe("turn-window", () => {
  test("returns all items when within window or search is active", () => {
    const items = [1, 2, 3, 4, 5];
    expect(computeTurnWindow(items, 10, false)).toEqual({
      visibleItems: [1, 2, 3, 4, 5],
      hiddenCount: 0,
      startIndex: 0,
    });
    expect(computeTurnWindow(items, 2, true)).toEqual({
      visibleItems: [1, 2, 3, 4, 5],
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
  });

  test("expandWindowForPosition grows window to include earlier focused turn", () => {
    expect(expandWindowForPosition(100, 40, 80)).toBe(40);
    expect(expandWindowForPosition(100, 40, 60)).toBe(40);
    expect(expandWindowForPosition(100, 40, 59)).toBe(41);
    expect(expandWindowForPosition(100, 40, 0)).toBe(100);
    expect(expandWindowForPosition(100, 40, -1)).toBe(40);
  });

  test("nextTurnWindowSize steps and clamps to totalCount", () => {
    expect(nextTurnWindowSize(40, 100, 40)).toBe(80);
    expect(nextTurnWindowSize(80, 100, 40)).toBe(100);
  });
});
