import { Command } from "cmdk";
import {
  ArrowDownToLineIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  ClipboardCopyIcon,
  DownloadIcon,
  KeyboardIcon,
  SearchIcon,
  SquareIcon,
  SunMoonIcon,
  TerminalIcon,
  WrapTextIcon,
  WrenchIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import {
  hasCommandModifier,
  isPaletteTypingKey,
  paletteLayout,
  readPaletteMedia,
} from "./command-palette-layout";

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  canStop: boolean;
  hasTurns: boolean;
  toolsExpanded: boolean;
  codeWordWrap: boolean;
  themeLabel: string;
  onOpenSearch: () => void;
  onToggleToolsExpanded: () => void;
  onToggleCodeWordWrap: () => void;
  onNextToolTurn: () => void;
  onExportMarkdown: () => void;
  onCopyTranscript: () => void;
  onCopyLatestReply: () => void;
  onJumpToBottom: () => void;
  onFocusTerminal: () => void;
  onCycleTheme: () => void;
  onToggleShortcuts: () => void;
  onStopTurn: () => void;
}

export function CommandPalette({
  open,
  onClose,
  canStop,
  hasTurns,
  toolsExpanded,
  codeWordWrap,
  themeLabel,
  onOpenSearch,
  onToggleToolsExpanded,
  onToggleCodeWordWrap,
  onNextToolTurn,
  onExportMarkdown,
  onCopyTranscript,
  onCopyLatestReply,
  onJumpToBottom,
  onFocusTerminal,
  onCycleTheme,
  onToggleShortcuts,
  onStopTurn,
}: CommandPaletteProps) {
  const commandRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // `open` is a dependency so the media queries are read again on every open.
  const { autoFocusInput, sheet, showShortcutHints } = useMemo(
    () => paletteLayout(readPaletteMedia()),
    [open],
  );

  // Without input autofocus, focus the list itself: arrow keys still work and
  // no on-screen keyboard appears.
  useEffect(() => {
    if (open && !autoFocusInput) {
      commandRef.current?.focus({ preventScroll: true });
    }
  }, [open, autoFocusInput]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const run = (action: () => void) => {
    onClose();
    action();
  };

  const hint = (keys: string) => (showShortcutHints ? keys : undefined);

  return (
    <div
      aria-label="Command palette"
      aria-modal="true"
      className={`fixed inset-0 z-50 flex justify-center bg-background/60 backdrop-blur-sm ${
        sheet ? "items-end" : "items-start p-4 pt-[14vh]"
      }`}
      onClick={onClose}
      role="dialog"
    >
      <div
        className={`rat-glass-surface w-full overflow-hidden border shadow-2xl ${
          sheet
            ? "rounded-t-xl border-x-0 border-b-0 pb-[env(safe-area-inset-bottom)]"
            : "max-w-md rounded-xl"
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        <Command
          className="outline-none"
          label="Rex Chat Commands"
          onKeyDown={(event) => {
            if (
              event.target === inputRef.current ||
              hasCommandModifier(event)
            ) {
              return;
            }
            // The list is not an editable target, so a plain key would also
            // reach the window-level transcript shortcuts (e, t, w, ?, End).
            // cmdk still sees the key: it handles it after this callback.
            event.stopPropagation();
            if (isPaletteTypingKey(event)) inputRef.current?.focus();
          }}
          ref={commandRef}
        >
          <div className="flex items-center border-b border-border/70 px-3">
            <SearchIcon className="mr-2 size-3.5 shrink-0 text-muted-foreground" />
            <Command.Input
              autoFocus={autoFocusInput}
              className={`w-full bg-transparent outline-none placeholder:text-muted-foreground ${
                // iOS zooms the page when a focused input is smaller than 16px.
                sheet ? "h-12 text-base" : "h-10 text-sm"
              }`}
              placeholder="Type a command…"
              ref={inputRef}
            />
          </div>
          <Command.List
            className={`overflow-y-auto p-1.5 text-xs ${
              sheet ? "max-h-[60dvh] overscroll-contain" : "max-h-72"
            }`}
          >
            <Command.Empty className="py-6 text-center text-muted-foreground">
              No matching commands.
            </Command.Empty>

            <Command.Group
              className="px-1 py-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground"
              heading="Transcript"
            >
              <PaletteItem
                icon={<SearchIcon className="size-3.5" />}
                label="Search & filter transcript"
                onSelect={() => run(onOpenSearch)}
                shortcut={hint("⌘K")}
                touch={sheet}
              />
              {hasTurns && (
                <>
                  <PaletteItem
                    icon={
                      toolsExpanded ? (
                        <ChevronsDownUpIcon className="size-3.5" />
                      ) : (
                        <ChevronsUpDownIcon className="size-3.5" />
                      )
                    }
                    label={
                      toolsExpanded
                        ? "Collapse all tool & diff blocks"
                        : "Expand all tool & diff blocks"
                    }
                    onSelect={() => run(onToggleToolsExpanded)}
                    shortcut={hint("e")}
                    touch={sheet}
                  />
                  <PaletteItem
                    icon={<WrenchIcon className="size-3.5" />}
                    label="Jump to next turn with tools or diffs"
                    onSelect={() => run(onNextToolTurn)}
                    shortcut={hint("t")}
                    touch={sheet}
                  />
                  <PaletteItem
                    icon={<DownloadIcon className="size-3.5" />}
                    label="Export transcript as Markdown (.md)"
                    onSelect={() => run(onExportMarkdown)}
                    touch={sheet}
                  />
                  <PaletteItem
                    icon={<ClipboardCopyIcon className="size-3.5" />}
                    label="Copy full transcript as Markdown"
                    onSelect={() => run(onCopyTranscript)}
                    touch={sheet}
                  />
                  <PaletteItem
                    icon={<ClipboardCopyIcon className="size-3.5" />}
                    label="Copy latest assistant reply"
                    onSelect={() => run(onCopyLatestReply)}
                    shortcut={hint("⌘⇧C")}
                    touch={sheet}
                  />
                </>
              )}
              <PaletteItem
                icon={<ArrowDownToLineIcon className="size-3.5" />}
                label="Jump to bottom"
                onSelect={() => run(onJumpToBottom)}
                shortcut={hint("End")}
                touch={sheet}
              />
            </Command.Group>

            <Command.Group
              className="px-1 py-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground"
              heading="Session & View"
            >
              {canStop && (
                <PaletteItem
                  icon={<SquareIcon className="size-3.5 text-destructive" />}
                  label="Stop active turn"
                  onSelect={() => run(onStopTurn)}
                  shortcut={hint("Esc")}
                  touch={sheet}
                />
              )}
              <PaletteItem
                icon={<WrapTextIcon className="size-3.5" />}
                label={
                  codeWordWrap
                    ? "Disable code block word wrap"
                    : "Enable code block word wrap"
                }
                onSelect={() => run(onToggleCodeWordWrap)}
                shortcut={hint("w")}
                touch={sheet}
              />
              <PaletteItem
                icon={<TerminalIcon className="size-3.5" />}
                label="Focus original terminal"
                onSelect={() => run(onFocusTerminal)}
                touch={sheet}
              />
              <PaletteItem
                icon={<SunMoonIcon className="size-3.5" />}
                label={`Cycle theme (${themeLabel})`}
                onSelect={() => run(onCycleTheme)}
                touch={sheet}
              />
              <PaletteItem
                icon={<KeyboardIcon className="size-3.5" />}
                label="Show keyboard shortcuts"
                onSelect={() => run(onToggleShortcuts)}
                shortcut={hint("?")}
                touch={sheet}
              />
            </Command.Group>
          </Command.List>
        </Command>
      </div>
    </div>
  );
}

function PaletteItem({
  icon,
  label,
  shortcut,
  touch,
  onSelect,
}: {
  icon: React.ReactNode;
  label: string;
  shortcut?: string;
  touch: boolean;
  onSelect: () => void;
}) {
  return (
    <Command.Item
      className={`flex cursor-pointer items-center justify-between rounded-md px-2.5 text-foreground aria-selected:bg-accent aria-selected:text-accent-foreground ${
        touch ? "min-h-11 py-2.5 text-sm" : "py-2 text-xs"
      }`}
      onSelect={onSelect}
    >
      <span className="flex items-center gap-2">
        <span className="text-muted-foreground">{icon}</span>
        <span>{label}</span>
      </span>
      {shortcut && (
        <kbd className="rounded border border-border/70 bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
          {shortcut}
        </kbd>
      )}
    </Command.Item>
  );
}
