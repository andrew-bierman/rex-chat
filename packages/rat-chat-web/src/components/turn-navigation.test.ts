import { describe, expect, test } from "bun:test";
import { isEditableTarget, stepFocusedTurn } from "./turn-navigation";

describe("stepFocusedTurn", () => {
  test("returns null when there are no visible turns", () => {
    expect(stepFocusedTurn(null, "next", [])).toBeNull();
    expect(stepFocusedTurn(0, "prev", [])).toBeNull();
  });

  test("steps cleanly through visible indices and clamps at ends", () => {
    const visible = [1, 3, 7];
    expect(stepFocusedTurn(null, "prev", visible)).toBe(1);
    expect(stepFocusedTurn(null, "next", visible)).toBe(7);
    expect(stepFocusedTurn(1, "next", visible)).toBe(3);
    expect(stepFocusedTurn(3, "next", visible)).toBe(7);
    expect(stepFocusedTurn(7, "next", visible)).toBe(7);
    expect(stepFocusedTurn(3, "prev", visible)).toBe(1);
    expect(stepFocusedTurn(1, "prev", visible)).toBe(1);
  });

  test("recovers when focused turn is filtered out", () => {
    expect(stepFocusedTurn(2, "next", [1, 4])).toBe(1);
    expect(stepFocusedTurn(2, "prev", [1, 4])).toBe(4);
  });
});

describe("isEditableTarget", () => {
  test("detects input, textarea, select, and contentEditable elements", () => {
    expect(isEditableTarget({ tagName: "INPUT" })).toBe(true);
    expect(isEditableTarget({ tagName: "textarea" })).toBe(true);
    expect(isEditableTarget({ tagName: "SELECT" })).toBe(true);
    expect(isEditableTarget({ tagName: "DIV", isContentEditable: true })).toBe(true);
    expect(isEditableTarget({ tagName: "DIV", isContentEditable: false })).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});
