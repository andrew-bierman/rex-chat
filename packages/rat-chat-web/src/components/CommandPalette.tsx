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
import { useEffect } from "react";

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

  return (
    <div
      aria-label="Command palette"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-start justify-center bg-background/60 p-4 pt-[14vh] backdrop-blur-sm"
      onClick={onClose}
      role="dialog"
    >
      <div
        className="rat-glass-surface w-full max-w-md overflow-hidden rounded-xl border shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <Command label="Rex Chat Commands">
          <div className="flex items-center border-b border-border/70 px-3">
            <SearchIcon className="mr-2 size-3.5 shrink-0 text-muted-foreground" />
            <Command.Input
              autoFocus
              className="h-10 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
              placeholder="Type a command…"
            />
          </div>
          <Command.List className="max-h-72 overflow-y-auto p-1.5 text-xs">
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
                shortcut="⌘K"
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
                    shortcut="e"
                  />
                  <PaletteItem
                    icon={<WrenchIcon className="size-3.5" />}
                    label="Jump to next turn with tools or diffs"
                    onSelect={() => run(onNextToolTurn)}
                    shortcut="t"
                  />
                  <PaletteItem
                    icon={<DownloadIcon className="size-3.5" />}
                    label="Export transcript as Markdown (.md)"
                    onSelect={() => run(onExportMarkdown)}
                  />
                  <PaletteItem
                    icon={<ClipboardCopyIcon className="size-3.5" />}
                    label="Copy full transcript as Markdown"
                    onSelect={() => run(onCopyTranscript)}
                  />
                  <PaletteItem
                    icon={<ClipboardCopyIcon className="size-3.5" />}
                    label="Copy latest assistant reply"
                    onSelect={() => run(onCopyLatestReply)}
                    shortcut="⌘⇧C"
                  />
                </>
              )}
              <PaletteItem
                icon={<ArrowDownToLineIcon className="size-3.5" />}
                label="Jump to bottom"
                onSelect={() => run(onJumpToBottom)}
                shortcut="End"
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
                  shortcut="Esc"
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
                shortcut="w"
              />
              <PaletteItem
                icon={<TerminalIcon className="size-3.5" />}
                label="Focus original terminal"
                onSelect={() => run(onFocusTerminal)}
              />
              <PaletteItem
                icon={<SunMoonIcon className="size-3.5" />}
                label={`Cycle theme (${themeLabel})`}
                onSelect={() => run(onCycleTheme)}
              />
              <PaletteItem
                icon={<KeyboardIcon className="size-3.5" />}
                label="Show keyboard shortcuts"
                onSelect={() => run(onToggleShortcuts)}
                shortcut="?"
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
  onSelect,
}: {
  icon: React.ReactNode;
  label: string;
  shortcut?: string;
  onSelect: () => void;
}) {
  return (
    <Command.Item
      className="flex cursor-pointer items-center justify-between rounded-md px-2.5 py-2 text-xs text-foreground aria-selected:bg-accent aria-selected:text-accent-foreground"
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
