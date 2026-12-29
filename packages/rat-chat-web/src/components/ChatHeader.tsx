import { Shimmer } from "@/components/ai-elements/shimmer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatTokenCount } from "./turn-metrics";
import {
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  CommandIcon,
  DownloadIcon,
  EllipsisIcon,
  KeyboardIcon,
  MonitorIcon,
  MoonIcon,
  SearchIcon,
  SunIcon,
  TerminalIcon,
} from "lucide-react";

export type ConnectionState = "connecting" | "live" | "reconnecting";
export type ThemeMode = "system" | "light" | "dark";

export interface ChatHeaderProps {
  connectionState: ConnectionState;
  connectionTitle: string;
  session?: string | null;
  isMock: boolean;
  statusText: string;
  isLive: boolean;
  uncertain: boolean;
  unreadCount: number;
  searchOpen: boolean;
  paletteOpen: boolean;
  shortcutsOpen: boolean;
  hasTurns: boolean;
  toolsExpanded: boolean;
  sessionTokens?: number;
  sessionTokenTitle?: string;
  mode: ThemeMode;
  onToggleSearch: () => void;
  onTogglePalette: () => void;
  onToggleToolsExpanded: () => void;
  onExportMarkdown: () => void;
  onToggleShortcuts: () => void;
  onFocusTerminal: () => void;
  onCycleTheme: () => void;
  onJumpToUnread?: () => void;
}

export function ChatHeader({
  connectionState,
  connectionTitle,
  session,
  isMock,
  statusText,
  isLive,
  uncertain,
  unreadCount,
  searchOpen,
  paletteOpen,
  shortcutsOpen,
  hasTurns,
  toolsExpanded,
  sessionTokens,
  sessionTokenTitle,
  mode,
  onToggleSearch,
  onTogglePalette,
  onToggleToolsExpanded,
  onExportMarkdown,
  onToggleShortcuts,
  onFocusTerminal,
  onCycleTheme,
  onJumpToUnread,
}: ChatHeaderProps) {
  return (
    <header className="rat-glass-surface sticky top-0 z-20 flex h-11 shrink-0 items-center justify-between border-x-0 border-t-0 px-2.5 sm:px-3.5">
      <div className="flex items-center gap-2 min-w-0">
        <span
          aria-label={connectionTitle}
          className={`inline-block size-2 rounded-full shrink-0 ${
            connectionState === "live"
              ? "bg-emerald-500"
              : "bg-amber-500 animate-pulse"
          }`}
          title={connectionTitle}
        />
        <h1 className="truncate text-xs font-semibold tracking-tight">
          Rex Chat
        </h1>
        {session && (
          <Badge
            className="hidden sm:inline-flex rounded-md px-1.5 py-0 font-mono text-[10px] font-normal"
            variant="secondary"
          >
            {session}
          </Badge>
        )}
        {isMock && (
          <Badge
            className="rounded-md px-1.5 py-0 text-[10px]"
            variant="outline"
          >
            Mock
          </Badge>
        )}
        {unreadCount > 0 && (
          <button
            aria-label={`Jump to ${unreadCount} unread update${unreadCount === 1 ? "" : "s"}`}
            className="inline-flex items-center rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-medium text-primary-foreground transition-opacity hover:opacity-90 cursor-pointer"
            onClick={onJumpToUnread}
            title={`Jump to ${unreadCount} unread update${unreadCount === 1 ? "" : "s"}`}
            type="button"
          >
            {unreadCount} new
          </button>
        )}
      </div>

      <div className="flex items-center gap-1 sm:gap-1.5">
        {sessionTokens !== undefined && sessionTokens > 0 && (
          <Badge
            className="hidden md:inline-flex rounded-full px-2 py-0.5 font-mono text-[10px] font-normal text-muted-foreground"
            title={sessionTokenTitle || "Estimated session tokens"}
            variant="outline"
          >
            {formatTokenCount(sessionTokens)}
          </Badge>
        )}
        <Badge
          aria-live="polite"
          className="max-w-[115px] sm:max-w-[240px] truncate rounded-full px-2 sm:px-2.5 py-0.5 text-[11px] font-normal"
          role="status"
          title={statusText}
          variant={uncertain ? "destructive" : "secondary"}
        >
          {isLive ? <Shimmer duration={1.4}>{statusText}</Shimmer> : statusText}
        </Badge>
        <Button
          aria-label="Search transcript (Ctrl/Cmd+K)"
          aria-pressed={searchOpen}
          className="size-8 sm:size-7 rounded-md"
          onClick={onToggleSearch}
          size="icon"
          title="Search transcript (⌘K / Ctrl+K)"
          type="button"
          variant={searchOpen ? "secondary" : "ghost"}
        >
          <SearchIcon className="size-3.5" />
        </Button>
        <Button
          aria-pressed={paletteOpen}
          className="size-8 sm:size-7 rounded-md"
          onClick={onTogglePalette}
          size="icon"
          title="Command palette (⌘⇧P / Ctrl+Shift+P)"
          type="button"
          variant={paletteOpen ? "secondary" : "ghost"}
        >
          <EllipsisIcon className="size-3.5 sm:hidden" />
          <CommandIcon className="hidden size-3.5 sm:block" />
          <span className="sr-only sm:hidden">More actions</span>
          <span className="sr-only hidden sm:inline">
            Command palette (Ctrl/Cmd+Shift+P)
          </span>
        </Button>
        <Button
          aria-label={toolsExpanded ? "Collapse all tool & diff blocks (e)" : "Expand all tool & diff blocks (e)"}
          className="hidden sm:inline-flex size-7 rounded-md"
          disabled={!hasTurns}
          onClick={onToggleToolsExpanded}
          size="icon"
          title={toolsExpanded ? "Collapse all tool & diff blocks (e)" : "Expand all tool & diff blocks (e)"}
          type="button"
          variant="ghost"
        >
          {toolsExpanded ? (
            <ChevronsDownUpIcon className="size-3.5" />
          ) : (
            <ChevronsUpDownIcon className="size-3.5" />
          )}
        </Button>
        <Button
          aria-label="Export transcript as Markdown"
          className="hidden sm:inline-flex size-7 rounded-md"
          disabled={!hasTurns}
          onClick={onExportMarkdown}
          size="icon"
          title="Export transcript as Markdown (.md)"
          type="button"
          variant="ghost"
        >
          <DownloadIcon className="size-3.5" />
        </Button>
        <Button
          aria-label="Keyboard shortcuts (?)"
          aria-pressed={shortcutsOpen}
          className="hidden sm:inline-flex size-7 rounded-md"
          onClick={onToggleShortcuts}
          size="icon"
          title="Keyboard shortcuts (?)"
          type="button"
          variant={shortcutsOpen ? "secondary" : "ghost"}
        >
          <KeyboardIcon className="size-3.5" />
        </Button>
        <Button
          aria-label="Focus original terminal"
          className="size-8 sm:size-7 rounded-md"
          onClick={onFocusTerminal}
          size="icon"
          title="Focus original terminal"
          type="button"
          variant="ghost"
        >
          <TerminalIcon className="size-3.5" />
        </Button>
        <Button
          aria-label={`Theme: ${mode}`}
          className="hidden sm:inline-flex size-7 rounded-md"
          onClick={onCycleTheme}
          size="icon"
          title={`Theme: ${mode} (click to switch)`}
          type="button"
          variant="ghost"
        >
          {mode === "dark" ? (
            <MoonIcon className="size-3.5" />
          ) : mode === "light" ? (
            <SunIcon className="size-3.5" />
          ) : (
            <MonitorIcon className="size-3.5" />
          )}
        </Button>
      </div>
    </header>
  );
}
