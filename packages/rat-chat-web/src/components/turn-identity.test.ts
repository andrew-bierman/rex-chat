import { describe, expect, test } from "bun:test";
import { deepEqual, reuseEqualItems } from "./turn-identity";

describe("deepEqual", () => {
  test("compares nested objects and arrays", () => {
    expect(deepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBe(true);
    expect(deepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 3 }] })).toBe(false);
    expect(deepEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(deepEqual([1], { 0: 1 })).toBe(false);
    expect(deepEqual(null, {})).toBe(false);
  });
});

describe("reuseEqualItems", () => {
  test("keeps identity for equal items and adopts changed ones", () => {
    const prev = [{ r: "a" }, { r: "b" }];
    const next = [{ r: "a" }, { r: "b2" }, { r: "c" }];
    const out = reuseEqualItems(prev, next);
    expect(out[0]).toBe(prev[0]);
    expect(out[1]).toBe(next[1]);
    expect(out[2]).toBe(next[2]);
  });
});
