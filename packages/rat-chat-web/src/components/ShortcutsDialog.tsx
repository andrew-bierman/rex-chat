import { Button } from "@/components/ui/button";
import { XIcon } from "lucide-react";

const SHORTCUTS: Array<{ keys: string; description: string }> = [
  { keys: "⌘⇧P / Ctrl+Shift+P", description: "Open command palette" },
  { keys: "⌘K / Ctrl+K", description: "Search & filter transcript" },
  { keys: "j / k", description: "Next / previous turn" },
  { keys: "t / Shift+T", description: "Next / previous turn with tools or diffs" },
  { keys: "e", description: "Expand or collapse all tool & diff blocks" },
  { keys: "w", description: "Toggle word wrap in Markdown code blocks" },
  { keys: "Alt+↓ / Alt+↑", description: "Next / previous turn (anywhere)" },
  { keys: "End / ⌘↓", description: "Jump to bottom & clear unread" },
  { keys: "⌘⇧C / Ctrl+Shift+C", description: "Copy latest assistant reply" },
  { keys: "↑ / ↓ (composer)", description: "Navigate prompt history" },
  { keys: "Esc", description: "Close search/help or stop active turn" },
  { keys: "?", description: "Toggle this shortcuts panel" },
];

export function ShortcutsDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  if (!open) return null;

  return (
    <div
      aria-label="Keyboard shortcuts"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/60 p-4 backdrop-blur-sm"
      onClick={onClose}
      role="dialog"
    >
      <div
        className="rat-glass-surface w-full max-w-sm rounded-xl border p-4 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold">Keyboard Shortcuts</h2>
          <Button
            aria-label="Close keyboard shortcuts"
            className="size-7 rounded-md"
            onClick={onClose}
            size="icon"
            type="button"
            variant="ghost"
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
        <dl className="space-y-2 text-xs">
          {SHORTCUTS.map((item) => (
            <div
              className="flex items-center justify-between gap-3"
              key={item.keys}
            >
              <dt className="text-muted-foreground">{item.description}</dt>
              <dd className="shrink-0 rounded border border-border/70 bg-muted/60 px-1.5 py-0.5 font-mono text-[11px]">
                {item.keys}
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}
