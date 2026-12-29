import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PermissionOffer } from "@/api/types";
import {
  formatPermissionAnnouncement,
  formatPermissionTitle,
  nextPermissionOptionIndex,
  optionVariant,
  PermissionOffers,
} from "./PermissionOffers";

describe("PermissionOffers helpers", () => {
  test("optionVariant maps permission options to visual button variants", () => {
    expect(optionVariant("allow_once")).toBe("default");
    expect(optionVariant("allow_always")).toBe("secondary");
    expect(optionVariant("reject_always")).toBe("destructive");
    expect(optionVariant("reject_once")).toBe("outline");
    expect(optionVariant("custom_option")).toBe("outline");
  });

  test("formatPermissionTitle trims text and provides fallback when blank", () => {
    expect(formatPermissionTitle("  Run git status?  ")).toBe("Run git status?");
    expect(formatPermissionTitle("")).toBe("Permission requested");
    expect(formatPermissionTitle("   ")).toBe("Permission requested");
  });

  test("formatPermissionAnnouncement summarizes empty, single, and multiple requests", () => {
    expect(formatPermissionAnnouncement([])).toBe("");
    expect(formatPermissionAnnouncement([{ title: "Run tests" }])).toBe(
      "Permission requested: Run tests",
    );
    expect(
      formatPermissionAnnouncement([{ title: "Read file" }, { title: "Write file" }]),
    ).toBe("2 permission requests pending. First: Read file");
  });

  test("nextPermissionOptionIndex wraps across Arrow, Home, and End keys", () => {
    expect(nextPermissionOptionIndex(0, 3, "ArrowRight")).toBe(1);
    expect(nextPermissionOptionIndex(2, 3, "ArrowRight")).toBe(0);
    expect(nextPermissionOptionIndex(2, 3, "ArrowDown")).toBe(0);
    expect(nextPermissionOptionIndex(0, 3, "ArrowLeft")).toBe(2);
    expect(nextPermissionOptionIndex(1, 3, "ArrowUp")).toBe(0);
    expect(nextPermissionOptionIndex(2, 3, "Home")).toBe(0);
    expect(nextPermissionOptionIndex(0, 3, "End")).toBe(2);

    // Non-navigation keys or trivial/out-of-bounds groups return null
    expect(nextPermissionOptionIndex(0, 3, "Tab")).toBeNull();
    expect(nextPermissionOptionIndex(0, 3, "Enter")).toBeNull();
    expect(nextPermissionOptionIndex(0, 3, "Escape")).toBeNull();
    expect(nextPermissionOptionIndex(0, 1, "ArrowRight")).toBeNull();
    expect(nextPermissionOptionIndex(-1, 3, "ArrowRight")).toBeNull();
    expect(nextPermissionOptionIndex(3, 3, "ArrowRight")).toBeNull();
  });
});

describe("PermissionOffers ARIA markup", () => {
  test("keeps polite status live region mounted without a section when there are no offers", () => {
    const html = renderToStaticMarkup(
      createElement(PermissionOffers, {
        offers: [],
        disabled: false,
        onRespond: () => {},
      }),
    );
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('aria-atomic="true"');
    expect(html).not.toContain("<section");
  });

  test("links permission card, action group, and buttons to the title without conflicting role=alert", () => {
    const offers: PermissionOffer[] = [
      ["t-1", "p-1", "allow_once", "Allow once", "Run `git status` in workspace?"],
      ["t-1", "p-1", "reject_once", "Reject once", "Run `git status` in workspace?"],
      ["t-1", "p-1", "reject_always", "Reject always", "Run `git status` in workspace?"],
    ];

    const html = renderToStaticMarkup(
      createElement(PermissionOffers, {
        offers,
        disabled: false,
        onRespond: () => {},
      }),
    );

    expect(html).toContain("<section");
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('aria-atomic="true"');
    expect(html).toContain("Permission requested: Run `git status` in workspace?");
    expect(html).toContain('aria-label="Permission request"');
    expect(html).not.toContain('role="alert"');
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-hidden="true"');

    const titleIdMatch = html.match(/<span id="([^"]+-permission-0)">Run `git status` in workspace\?<\/span>/);
    expect(titleIdMatch).not.toBeNull();
    const titleId = titleIdMatch![1];

    expect(html).toContain(`aria-labelledby="${titleId}"`);
    const describedMatches = html.match(new RegExp(`aria-describedby="${titleId}"`, "g")) ?? [];
    expect(describedMatches.length).toBe(3);

    expect(html).toContain(">Allow once</button>");
    expect(html).toContain(">Reject once</button>");
    expect(html).toContain(">Reject always</button>");
    expect(html).toContain('data-variant="default"');
    expect(html).toContain('data-variant="outline"');
    expect(html).toContain('data-variant="destructive"');
  });

  test("supports multiple object-format offers with distinct IDs and plural region label", () => {
    const offers: PermissionOffer[] = [
      {
        turn_id: "t-1",
        permission_id: "p-1",
        option_id: "allow_once",
        label: "Allow once",
        title: "Read package.json",
      },
      {
        turn_id: "t-1",
        permission_id: "p-2",
        option_id: "allow_always",
        label: "Allow always",
        title: "   ",
      },
    ];

    const html = renderToStaticMarkup(
      createElement(PermissionOffers, {
        offers,
        disabled: true,
        onRespond: () => {},
      }),
    );

    expect(html).toContain('aria-label="Permission requests (2)"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("Read package.json");
    expect(html).toContain("Permission requested");
    expect(html).toMatch(/-permission-0"/);
    expect(html).toMatch(/-permission-1"/);

    const disabledButtons = html.match(/<button[^>]*disabled=""/g) ?? [];
    expect(disabledButtons.length).toBe(2);
  });
});
