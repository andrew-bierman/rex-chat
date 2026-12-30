import { Button } from "@/components/ui/button";
import { XIcon } from "lucide-react";
import { useEffect, useId, useRef } from "react";

export interface ShortcutItem {
  keys: string;
  description: string;
}

export interface ShortcutGroup {
  label: string;
  items: readonly ShortcutItem[];
}

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    label: "Navigation",
    items: [
      { keys: "⌘⇧P / Ctrl+Shift+P", description: "Open command palette" },
      { keys: "⌘K / Ctrl+K", description: "Search & filter transcript" },
      { keys: "j / k", description: "Next / previous turn" },
      {
        keys: "t / Shift+T",
        description: "Next / previous turn with tools or diffs",
      },
      { keys: "Alt+↓ / Alt+↑", description: "Next / previous turn (anywhere)" },
      { keys: "End / ⌘↓", description: "Jump to bottom & clear unread" },
    ],
  },
  {
    label: "Transcript",
    items: [
      { keys: "e", description: "Expand or collapse all tool & diff blocks" },
      { keys: "w", description: "Toggle word wrap in Markdown code blocks" },
      { keys: "⌘⇧C / Ctrl+Shift+C", description: "Copy latest assistant reply" },
    ],
  },
  {
    label: "Composer & General",
    items: [
      { keys: "↑ / ↓ (composer)", description: "Navigate prompt history" },
      { keys: "Esc", description: "Close search/help or stop active turn" },
      { keys: "?", description: "Toggle this shortcuts panel" },
    ],
  },
];

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Computes the next wrapped focusable index for modal Tab / Shift+Tab trapping. */
export function computeNextDialogFocusIndex(
  currentIndex: number,
  total: number,
  shiftKey: boolean,
): number {
  if (total <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= total) {
    return shiftKey ? total - 1 : 0;
  }
  return shiftKey
    ? (currentIndex - 1 + total) % total
    : (currentIndex + 1) % total;
}

export function ShortcutsDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const active = document.activeElement;
    previousFocusRef.current = active instanceof HTMLElement ? active : null;
    (closeButtonRef.current ?? dialogRef.current)?.focus();

    return () => {
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (target && target.isConnected) {
        target.focus();
      }
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      aria-labelledby={titleId}
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/60 p-4 backdrop-blur-sm"
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
          return;
        }
        if (e.key === "Tab" && dialogRef.current) {
          const focusables = Array.from(
            dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
          );
          if (focusables.length === 0) {
            e.preventDefault();
            dialogRef.current.focus();
            return;
          }
          const currentIndex = focusables.indexOf(
            document.activeElement as HTMLElement,
          );
          const nextIndex = computeNextDialogFocusIndex(
            currentIndex,
            focusables.length,
            e.shiftKey,
          );
          if (nextIndex >= 0) {
            e.preventDefault();
            focusables[nextIndex]?.focus();
          }
        }
      }}
      role="dialog"
    >
      <div
        className="rat-glass-surface max-h-[85vh] w-full max-w-sm overflow-y-auto rounded-xl border p-4 shadow-xl focus:outline-none"
        onClick={(e) => e.stopPropagation()}
        ref={dialogRef}
        tabIndex={-1}
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold" id={titleId}>
            Keyboard Shortcuts
          </h2>
          <Button
            aria-label="Close keyboard shortcuts"
            className="size-7 rounded-md"
            onClick={onClose}
            ref={closeButtonRef}
            size="icon"
            title="Close shortcuts (Esc)"
            type="button"
            variant="ghost"
          >
            <XIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
        <div className="space-y-3">
          {SHORTCUT_GROUPS.map((group) => (
            <section aria-label={group.label} key={group.label}>
              <h3 className="mb-1.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground/80">
                {group.label}
              </h3>
              <dl className="space-y-1.5 text-xs">
                {group.items.map((item) => (
                  <div
                    className="flex items-center justify-between gap-3"
                    key={item.keys}
                  >
                    <dt className="text-muted-foreground">
                      {item.description}
                    </dt>
                    <dd className="shrink-0">
                      <kbd className="rounded border border-border/70 bg-muted/60 px-1.5 py-0.5 font-mono text-[11px]">
                        {item.keys}
                      </kbd>
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
