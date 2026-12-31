import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatState, DraftAttachment } from "@/api/types";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  ChatComposer,
  type ChatComposerProps,
  formatAttachmentSummary,
  getComposerPlaceholder,
} from "./ChatComposer";

function makeState(overrides: Partial<ChatState> = {}): ChatState {
  return {
    session: "s-1",
    capabilities: { resourceLink: true, embeddedContext: true, image: true },
    status: "Ready",
    blocked: false,
    history: [],
    history_from: 0,
    pending: null,
    pending_files: 0,
    turn: null,
    offers: [],
    revision: 1,
    submission: null,
    ...overrides,
  };
}

function makeAttachment(overrides: Partial<DraftAttachment> = {}): DraftAttachment {
  return {
    id: "att-1",
    label: "Ref: src/main.ts",
    sizeBytes: 1500,
    payload: { type: "reference", path: "src/main.ts" },
    ...overrides,
  };
}

function renderComposer(overrides: Partial<ChatComposerProps> = {}): string {
  const props: ChatComposerProps = {
    state: makeState(),
    text: "",
    onTextChange: () => {},
    attachments: [],
    onAddAttachment: () => {},
    onRemoveAttachment: () => {},
    writing: false,
    awaitingSend: false,
    uncertain: false,
    onNotice: () => {},
    onSend: () => {},
    onStop: () => {},
    ...overrides,
  };

  return renderToStaticMarkup(
    createElement(TooltipProvider, null, createElement(ChatComposer, props)),
  );
}

describe("ChatComposer helpers", () => {
  test("getComposerPlaceholder reflects blocked, active, and ready states", () => {
    expect(getComposerPlaceholder(null)).toContain("Ask Rat anything");
    expect(getComposerPlaceholder(makeState())).toContain("Ask Rat anything");
    expect(getComposerPlaceholder(makeState({ blocked: true }))).toBe("Session is blocked…");
    expect(
      getComposerPlaceholder(
        makeState({ turn: { id: "t-1", cursor: 1, active: true, events: [] } }),
      ),
    ).toBe("Agent is working…");
    expect(
      getComposerPlaceholder(
        makeState({
          blocked: true,
          turn: { id: "t-1", cursor: 1, active: true, events: [] },
        }),
      ),
    ).toBe("Session is blocked…");
  });

  test("formatAttachmentSummary computes count, MAX_ATTACHMENTS cap, and rounded KiB", () => {
    expect(formatAttachmentSummary([])).toEqual({
      text: "0/8 · 0 KiB",
      ariaLabel: "0 of 8 attachments staged, 0 KiB",
    });
    expect(
      formatAttachmentSummary([
        makeAttachment({ sizeBytes: 512 }),
        makeAttachment({ id: "att-2", sizeBytes: 1536 }),
      ]),
    ).toEqual({
      text: "2/8 · 2 KiB",
      ariaLabel: "2 of 8 attachments staged, 2 KiB",
    });
  });
});

describe("ChatComposer ARIA & keyboard markup", () => {
  test("renders accessible form landmark, describedby keyboard hint, and disclosure attributes", () => {
    const html = renderComposer({ text: "Explain this diff" });

    expect(html).toContain('aria-label="Message composer"');
    expect(html).toContain('aria-busy="false"');
    expect(html).toContain('aria-label="Prompt"');
    expect(html).toContain('aria-keyshortcuts="Enter"');

    const hintIdMatch = html.match(/<p class="sr-only" id="([^"]+)">/);
    expect(hintIdMatch).not.toBeNull();
    const hintId = hintIdMatch![1];
    expect(html).toContain(`aria-describedby="${hintId}"`);

    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Attachments"');
    expect(html).toContain('aria-label="Attach resource reference"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("aria-controls=");

    // Hidden file inputs are excluded from the tab order and accessibility tree
    expect(html).toContain('type="file"');
    expect(html).toContain('tabindex="-1"');
    expect(html).toContain('aria-hidden="true"');

    // Send button is enabled when prompt text is present
    expect(html).toContain('aria-label="Send message"');
    expect(html).toContain('type="submit"');
    expect(html).not.toMatch(/aria-label="Send message"[^>]*disabled/);
  });

  test("omits attachment group when session reports no attachment capabilities", () => {
    const html = renderComposer({
      state: makeState({
        capabilities: { resourceLink: false, embeddedContext: false, image: false },
      }),
    });

    expect(html).not.toContain('aria-label="Attachments"');
    expect(html).not.toContain('aria-label="Attach resource reference"');
    expect(html).not.toContain('aria-label="Attach text file"');
    expect(html).not.toContain('aria-label="Attach image"');
  });

  test("renders staged attachments as ARIA list with focus-visible remove controls and live status", () => {
    const html = renderComposer({
      attachments: [
        makeAttachment({ id: "a1", label: "Ref: src/app.ts", sizeBytes: 1025 }),
      ],
    });

    expect(html).toContain('role="list"');
    expect(html).toContain('aria-label="Staged attachments"');
    expect(html).toContain('role="listitem"');
    expect(html).toContain('aria-label="Remove Ref: src/app.ts"');
    expect(html).toContain("focus-visible:ring-2");
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('aria-atomic="true"');
    expect(html).toContain('aria-label="1 of 8 attachments staged, 2 KiB"');

    const hintId = html.match(/<p class="sr-only" id="([^"]+)">/)?.[1];
    const statusId = html.match(/id="([^"]+-attachments-status)"/)?.[1];
    expect(hintId).toBeTruthy();
    expect(statusId).toBeTruthy();
    expect(html).toContain(`aria-describedby="${hintId} ${statusId}"`);
  });

  test("renders draft size hint accessibly and allows multiple file inputs", () => {
    const html = renderComposer({ text: "a".repeat(200) });
    expect(html).toContain("~50 tok · 200 chars");
    // Screen-reader accessible on narrow viewports, visible from sm up.
    expect(html).toContain("sr-only sm:not-sr-only");
    expect(html).toContain("multiple");
  });

  test("marks form and textarea busy and locks controls while writing or awaitingSend", () => {
    const html = renderComposer({
      text: "Running...",
      writing: true,
      attachments: [makeAttachment()],
    });

    expect(html).toContain('aria-busy="true"');
    expect(html).toMatch(/<textarea[^>]*readonly=""/i);
    expect(html).toMatch(/aria-label="Remove Ref: src\/main\.ts"[^>]*disabled=""/);
    expect(html).toMatch(/aria-label="Send message"[^>]*disabled=""/);
  });

  test("links expanded resource reference disclosure panel via aria-controls and labels input", () => {
    const html = renderComposer({ defaultShowRefInput: true });

    expect(html).toContain('aria-expanded="true"');
    const panelIdMatch = html.match(/id="([^"]+-ref-panel)"/);
    expect(panelIdMatch).not.toBeNull();
    const panelId = panelIdMatch![1];
    expect(html).toContain(`aria-controls="${panelId}"`);
    expect(html).toContain('aria-label="Resource path or URI"');
    expect(html).toContain('aria-label="Add resource reference"');
    expect(html).toMatch(/aria-label="Add resource reference"[^>]*disabled=""/);
  });

  test("renders Stop button with Escape shortcut while a turn is active", () => {
    const activeHtml = renderComposer({
      state: makeState({
        turn: { id: "t-1", cursor: 2, active: true, events: [] },
      }),
    });

    expect(activeHtml).toContain('aria-label="Stop generation"');
    expect(activeHtml).toContain('aria-keyshortcuts="Escape"');
    expect(activeHtml).not.toContain('aria-label="Send message"');
    expect(activeHtml).not.toMatch(/aria-label="Stop generation"[^>]*disabled/);

    const stoppingHtml = renderComposer({
      state: makeState({
        turn: { id: "t-1", cursor: 2, active: true, stopping: true, events: [] },
      }),
    });
    expect(stoppingHtml).toMatch(/aria-label="Stopping generation"[^>]*disabled=""/);
  });
});
