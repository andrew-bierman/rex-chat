import { describe, expect, test } from "bun:test";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  computeNextDialogFocusIndex,
  SHORTCUT_GROUPS,
  ShortcutsDialog,
} from "./ShortcutsDialog";
import {
  formatSearchMatchSummary,
  resolveSearchBarKeyAction,
  TranscriptSearchBar,
} from "./TranscriptSearchBar";

describe("TranscriptSearchBar ARIA and keyboard UX", () => {
  test("resolveSearchBarKeyAction handles Escape, Enter, Shift+Enter, F3, and empty matches", () => {
    expect(resolveSearchBarKeyAction("Escape", false, 0)).toBe("close");
    expect(resolveSearchBarKeyAction("Escape", true, 5)).toBe("close");
    expect(resolveSearchBarKeyAction("Enter", false, 3)).toBe("next");
    expect(resolveSearchBarKeyAction("Enter", true, 3)).toBe("prev");
    expect(resolveSearchBarKeyAction("F3", false, 3)).toBe("next");
    expect(resolveSearchBarKeyAction("F3", true, 3)).toBe("prev");
    expect(resolveSearchBarKeyAction("Enter", false, 0)).toBeNull();
    expect(resolveSearchBarKeyAction("F3", false, 0)).toBeNull();
    expect(resolveSearchBarKeyAction("a", false, 3)).toBeNull();
  });

  test("formatSearchMatchSummary produces visual counter and screen-reader announcements", () => {
    expect(formatSearchMatchSummary(false, 0, 10, null)).toEqual({
      compact: "",
      announcement: "",
    });
    expect(formatSearchMatchSummary(true, 0, 10, null)).toEqual({
      compact: "0/10",
      announcement: "No matching turns out of 10",
    });
    expect(formatSearchMatchSummary(true, 1, 10, null)).toEqual({
      compact: "1/10",
      announcement: "1 matching turn out of 10",
    });
    expect(formatSearchMatchSummary(true, 4, 12, 1)).toEqual({
      compact: "2/4 (12)",
      announcement: "Match 2 of 4 matching turns out of 12",
    });
  });

  test("renders search landmark, live status region, clear button, and navigation controls", () => {
    const noop = () => undefined;
    const html = renderToStaticMarkup(
      <TranscriptSearchBar
        activeMatchPosition={1}
        inputRef={createRef<HTMLInputElement>()}
        matchCount={3}
        onClose={noop}
        onQueryChange={noop}
        onStepMatch={noop}
        query="error"
        totalCount={8}
      />,
    );

    expect(html).toContain('role="search"');
    expect(html).toContain('aria-label="Transcript search"');
    expect(html).toContain('type="search"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('role="status"');
    expect(html).toContain("2/3 (8)");
    expect(html).toContain("Match 2 of 3 matching turns out of 8");
    expect(html).toContain('aria-label="Clear search query"');
    expect(html).toContain('aria-label="Previous matching turn"');
    expect(html).toContain('aria-label="Next matching turn"');
    expect(html).toContain('aria-label="Close transcript search"');

    const emptyHtml = renderToStaticMarkup(
      <TranscriptSearchBar
        activeMatchPosition={null}
        inputRef={createRef<HTMLInputElement>()}
        matchCount={0}
        onClose={noop}
        onQueryChange={noop}
        onStepMatch={noop}
        query=""
        totalCount={8}
      />,
    );
    expect(emptyHtml).not.toContain('aria-label="Clear search query"');
    expect(emptyHtml).not.toContain('aria-label="Previous matching turn"');
  });
});

describe("ShortcutsDialog ARIA, grouping, and focus-trap helpers", () => {
  test("computeNextDialogFocusIndex wraps Tab and Shift+Tab cleanly", () => {
    expect(computeNextDialogFocusIndex(0, 3, false)).toBe(1);
    expect(computeNextDialogFocusIndex(2, 3, false)).toBe(0);
    expect(computeNextDialogFocusIndex(0, 3, true)).toBe(2);
    expect(computeNextDialogFocusIndex(1, 3, true)).toBe(0);
    expect(computeNextDialogFocusIndex(-1, 3, false)).toBe(0);
    expect(computeNextDialogFocusIndex(-1, 3, true)).toBe(2);
    expect(computeNextDialogFocusIndex(0, 0, false)).toBe(-1);
  });

  test("renders nothing when closed and semantic aria-labelledby modal with kbd shortcuts when open", () => {
    expect(
      renderToStaticMarkup(<ShortcutsDialog onClose={() => undefined} open={false} />),
    ).toBe("");

    const html = renderToStaticMarkup(
      <ShortcutsDialog onClose={() => undefined} open={true} />,
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    const labelledBy = /aria-labelledby="([^"]+)"/.exec(html)?.[1];
    expect(labelledBy).toBeTruthy();
    expect(html).toContain(`id="${labelledBy}"`);
    expect(html).toContain("Keyboard Shortcuts");
    expect(html).toContain('aria-label="Close keyboard shortcuts"');
    expect(html).toContain("<kbd");
    const totalShortcuts = SHORTCUT_GROUPS.reduce(
      (sum, g) => sum + g.items.length,
      0,
    );
    expect(totalShortcuts).toBe(12);
    expect(html.match(/<kbd /g)).toHaveLength(totalShortcuts);
  });
});
