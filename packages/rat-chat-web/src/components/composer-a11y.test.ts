import { describe, expect, test } from "bun:test";
import { normalizeOffers, type PermissionOffer } from "../api/types";
import {
  attachmentSummaryLabel,
  COMPOSER_KEYBOARD_HINT,
  composerPlaceholder,
  composerStatusMessage,
  domIdToken,
  formatKiB,
  joinAriaIds,
  nextFocusedIndex,
  permissionActionLabel,
  permissionOptionVariant,
  permissionRegionSummary,
} from "./composer-a11y";

describe("composer-a11y", () => {
  test("COMPOSER_KEYBOARD_HINT documents send, newline, and history navigation keys", () => {
    expect(COMPOSER_KEYBOARD_HINT).toContain("Enter");
    expect(COMPOSER_KEYBOARD_HINT).toContain("Shift+Enter");
    expect(COMPOSER_KEYBOARD_HINT).toContain("Up and Down");
  });

  test("composerPlaceholder reflects blocked, active turn, and idle states", () => {
    expect(composerPlaceholder({ blocked: true, turnActive: false })).toBe(
      "Session is blocked…",
    );
    expect(composerPlaceholder({ blocked: true, turnActive: true })).toBe(
      "Session is blocked…",
    );
    expect(composerPlaceholder({ blocked: false, turnActive: true })).toBe(
      "Agent is working…",
    );
    expect(composerPlaceholder({ blocked: false, turnActive: false })).toBe(
      "Ask Rat anything… (Enter to send, Shift+Enter for newline)",
    );
  });

  test("composerStatusMessage prioritizes active conditions and stays silent when idle", () => {
    const idle = {
      blocked: false,
      turnActive: false,
      writing: false,
      awaitingSend: false,
      uncertain: false,
      readingAttachments: 0,
    };

    expect(composerStatusMessage(idle)).toBe("");
    expect(composerStatusMessage({ ...idle, readingAttachments: 1 })).toBe(
      "Reading attachment…",
    );
    expect(composerStatusMessage({ ...idle, readingAttachments: 3 })).toBe(
      "Reading 3 attachments…",
    );
    expect(composerStatusMessage({ ...idle, writing: true })).toBe("Sending message…");
    expect(composerStatusMessage({ ...idle, awaitingSend: true })).toBe("Sending message…");
    expect(composerStatusMessage({ ...idle, uncertain: true })).toBe(
      "Connection state uncertain; controls are locked.",
    );
    expect(composerStatusMessage({ ...idle, blocked: true })).toBe("Session is blocked.");
    expect(composerStatusMessage({ ...idle, turnActive: true })).toBe(
      "Agent is working. Press Stop to cancel.",
    );

    // Priority order: readingAttachments > writing/awaitingSend > uncertain > blocked > turnActive.
    expect(
      composerStatusMessage({
        readingAttachments: 2,
        writing: true,
        awaitingSend: true,
        uncertain: true,
        blocked: true,
        turnActive: true,
      }),
    ).toBe("Reading 2 attachments…");
    expect(
      composerStatusMessage({
        readingAttachments: 0,
        writing: false,
        awaitingSend: true,
        uncertain: true,
        blocked: true,
        turnActive: true,
      }),
    ).toBe("Sending message…");
    expect(
      composerStatusMessage({
        readingAttachments: 0,
        writing: false,
        awaitingSend: false,
        uncertain: true,
        blocked: true,
        turnActive: true,
      }),
    ).toBe("Connection state uncertain; controls are locked.");
  });

  test("formatKiB and attachmentSummaryLabel handle zero, singular, plural, and invalid values", () => {
    expect(formatKiB(0)).toBe(0);
    expect(formatKiB(-50)).toBe(0);
    expect(formatKiB(Number.NaN)).toBe(0);
    expect(formatKiB(Number.POSITIVE_INFINITY)).toBe(0);
    expect(formatKiB(1)).toBe(1);
    expect(formatKiB(1024)).toBe(1);
    expect(formatKiB(1025)).toBe(2);

    expect(attachmentSummaryLabel(0, 0)).toBe("No attachments staged");
    expect(attachmentSummaryLabel(1, 512)).toBe("1 of 8 attachment staged, 1 KiB total");
    expect(attachmentSummaryLabel(3, 2049)).toBe("3 of 8 attachments staged, 3 KiB total");
  });

  test("joinAriaIds omits falsy/blank entries and returns undefined when empty", () => {
    expect(joinAriaIds(undefined, null, false, "", "   ")).toBeUndefined();
    expect(joinAriaIds("hint-id", false, "summary-id")).toBe("hint-id summary-id");
    expect(joinAriaIds("  only-id  ", undefined)).toBe("only-id");
  });

  test("permissionOptionVariant maps all option kinds deterministically", () => {
    expect(permissionOptionVariant("allow_once")).toBe("default");
    expect(permissionOptionVariant("allow_always")).toBe("secondary");
    expect(permissionOptionVariant("reject_once")).toBe("outline");
    expect(permissionOptionVariant("reject_always")).toBe("destructive");
    expect(permissionOptionVariant("custom_option")).toBe("outline");
  });

  test("permissionActionLabel starts with the visible label (WCAG 2.5.3 Label in Name)", () => {
    expect(permissionActionLabel("Allow once", "Run git status")).toBe(
      "Allow once: Run git status",
    );
    expect(permissionActionLabel("Reject always", "   ")).toBe("Reject always");
    expect(permissionActionLabel("  Allow always ", "  Write file  ")).toBe(
      "Allow always: Write file",
    );
    expect(permissionActionLabel("", "Approve tool")).toBe("Approve tool");
  });

  test("permissionRegionSummary integrates cleanly with normalized tuple and object offers", () => {
    expect(permissionRegionSummary([])).toBe("");
    expect(permissionRegionSummary([{ title: "   " }])).toBe(
      "1 permission request needs your response.",
    );

    const singleOffer: PermissionOffer[] = [
      ["turn-1", "perm-1", "allow_once", "Allow once", "Run git status"],
      ["turn-1", "perm-1", "reject_once", "Reject once", "Run git status"],
    ];
    const singleGroup = normalizeOffers(singleOffer);
    expect(singleGroup).toHaveLength(1);
    expect(permissionRegionSummary(singleGroup)).toBe("Permission required: Run git status");

    const multipleOffers: PermissionOffer[] = [
      {
        turn_id: "turn-1",
        permission_id: "perm-1",
        option_id: "allow_once",
        label: "Allow once",
        title: "Run git status",
      },
      {
        turn_id: "turn-1",
        permission_id: "perm-2",
        option_id: "allow_always",
        label: "Allow always",
        title: "Edit README.md",
      },
    ];
    const multipleGroups = normalizeOffers(multipleOffers);
    expect(multipleGroups).toHaveLength(2);
    expect(permissionRegionSummary(multipleGroups)).toBe(
      "2 permission requests need your response.",
    );
  });

  test("nextFocusedIndex wraps across arrow keys and supports Home/End", () => {
    expect(nextFocusedIndex(0, 0, "ArrowRight")).toBeNull();
    expect(nextFocusedIndex(0, 1, "ArrowRight")).toBeNull();
    expect(nextFocusedIndex(0, 4, "Tab")).toBeNull();
    expect(nextFocusedIndex(0, 4, "Enter")).toBeNull();

    expect(nextFocusedIndex(0, 4, "ArrowRight")).toBe(1);
    expect(nextFocusedIndex(3, 4, "ArrowRight")).toBe(0);
    expect(nextFocusedIndex(1, 4, "ArrowDown")).toBe(2);

    expect(nextFocusedIndex(0, 4, "ArrowLeft")).toBe(3);
    expect(nextFocusedIndex(2, 4, "ArrowLeft")).toBe(1);
    expect(nextFocusedIndex(0, 4, "ArrowUp")).toBe(3);

    expect(nextFocusedIndex(2, 4, "Home")).toBe(0);
    expect(nextFocusedIndex(0, 4, "End")).toBe(3);

    // Unfocused group fallback (-1)
    expect(nextFocusedIndex(-1, 3, "ArrowRight")).toBe(0);
    expect(nextFocusedIndex(-1, 3, "ArrowDown")).toBe(0);
    expect(nextFocusedIndex(-1, 3, "ArrowLeft")).toBe(2);
    expect(nextFocusedIndex(-1, 3, "ArrowUp")).toBe(2);
  });

  test("domIdToken sanitizes unsafe characters into valid DOM id fragments", () => {
    expect(domIdToken("turn-1:perm/2 with spaces")).toBe("turn-1_perm_2_with_spaces");
    expect(domIdToken("abc_123-XYZ")).toBe("abc_123-XYZ");
    expect(domIdToken("")).toBe("item");
  });
});
