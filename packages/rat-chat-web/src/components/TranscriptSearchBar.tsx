import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ChevronDownIcon, ChevronUpIcon, SearchIcon, XIcon } from "lucide-react";
import { type RefObject, useEffect, useId, useRef } from "react";

export interface TranscriptSearchBarProps {
  query: string;
  matchCount: number;
  totalCount: number;
  activeMatchPosition: number | null;
  inputRef: RefObject<HTMLInputElement | null>;
  onQueryChange: (value: string) => void;
  onStepMatch: (direction: "prev" | "next") => void;
  onClose: () => void;
}

export type SearchBarKeyAction = "next" | "prev" | "close" | null;

/** Maps transcript search input keydown events to navigation or close actions. */
export function resolveSearchBarKeyAction(
  key: string,
  shiftKey: boolean,
  matchCount: number,
): SearchBarKeyAction {
  if (key === "Escape") return "close";
  if ((key === "Enter" || key === "F3") && matchCount > 0) {
    return shiftKey ? "prev" : "next";
  }
  return null;
}

/** Formats visual counter and screen-reader status announcement for search results. */
export function formatSearchMatchSummary(
  hasQuery: boolean,
  matchCount: number,
  totalCount: number,
  activeMatchPosition: number | null,
): { compact: string; announcement: string } {
  if (!hasQuery) return { compact: "", announcement: "" };
  if (matchCount === 0) {
    return {
      compact: `0/${totalCount}`,
      announcement: `No matching turns out of ${totalCount}`,
    };
  }
  if (activeMatchPosition !== null) {
    return {
      compact: `${activeMatchPosition + 1}/${matchCount} (${totalCount})`,
      announcement: `Match ${activeMatchPosition + 1} of ${matchCount} matching turns out of ${totalCount}`,
    };
  }
  return {
    compact: `${matchCount}/${totalCount}`,
    announcement: `${matchCount} matching ${matchCount === 1 ? "turn" : "turns"} out of ${totalCount}`,
  };
}

export function TranscriptSearchBar({
  query,
  matchCount,
  totalCount,
  activeMatchPosition,
  inputRef,
  onQueryChange,
  onStepMatch,
  onClose,
}: TranscriptSearchBarProps) {
  const hasQuery = Boolean(query.trim());
  const statusId = useId();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  // Restore focus to whichever element opened search when the bar closes.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const active = document.activeElement;
    previousFocusRef.current = active instanceof HTMLElement ? active : null;
    return () => {
      const target = previousFocusRef.current;
      if (!target || !target.isConnected) return;
      const current = document.activeElement;
      const insideSearch =
        current !== null && Boolean(containerRef.current?.contains(current));
      if (
        current === null ||
        current === document.body ||
        insideSearch
      ) {
        target.focus();
      }
    };
  }, []);

  const summary = formatSearchMatchSummary(
    hasQuery,
    matchCount,
    totalCount,
    activeMatchPosition,
  );

  return (
    <div
      aria-label="Transcript search"
      className="rat-glass-surface z-10 border-x-0 border-t-0 px-2.5 py-1.5 sm:px-3.5"
      ref={containerRef}
      role="search"
    >
      <div className="mx-auto flex w-full max-w-3xl items-center gap-1.5 sm:gap-2">
        <SearchIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        <Input
          aria-describedby={hasQuery ? statusId : undefined}
          aria-keyshortcuts="Enter Shift+Enter F3 Escape"
          aria-label="Filter transcript turns"
          className="h-7 flex-1 border-0 bg-transparent px-1 text-xs shadow-none focus-visible:ring-0"
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={(e) => {
            const action = resolveSearchBarKeyAction(
              e.key,
              e.shiftKey,
              matchCount,
            );
            if (action === "close") {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            } else if (action === "next" || action === "prev") {
              e.preventDefault();
              onStepMatch(action);
            }
          }}
          placeholder="Filter turns by prompt, reply, file, or diff… (Enter to jump)"
          ref={inputRef}
          type="search"
          value={query}
        />
        {query.length > 0 && (
          <Button
            aria-label="Clear search query"
            className="h-6 rounded-md px-1.5 text-[10px] text-muted-foreground"
            onClick={() => {
              onQueryChange("");
              inputRef.current?.focus();
            }}
            size="sm"
            type="button"
            variant="ghost"
          >
            Clear
          </Button>
        )}
        <span
          aria-atomic="true"
          aria-live="polite"
          className={
            hasQuery
              ? "shrink-0 font-mono text-[10px] text-muted-foreground"
              : "sr-only"
          }
          id={statusId}
          role="status"
        >
          {hasQuery ? (
            <>
              <span aria-hidden="true">{summary.compact}</span>
              <span className="sr-only">{summary.announcement}</span>
            </>
          ) : null}
        </span>
        {hasQuery && matchCount > 0 && (
          <div
            aria-label="Match navigation"
            className="flex items-center gap-0.5"
            role="group"
          >
            <Button
              aria-label="Previous matching turn"
              className="size-6 rounded-md"
              onClick={() => onStepMatch("prev")}
              size="icon"
              title="Previous match (Shift+Enter)"
              type="button"
              variant="ghost"
            >
              <ChevronUpIcon aria-hidden="true" className="size-3.5" />
            </Button>
            <Button
              aria-label="Next matching turn"
              className="size-6 rounded-md"
              onClick={() => onStepMatch("next")}
              size="icon"
              title="Next match (Enter)"
              type="button"
              variant="ghost"
            >
              <ChevronDownIcon aria-hidden="true" className="size-3.5" />
            </Button>
          </div>
        )}
        <Button
          aria-label="Close transcript search"
          className="size-6 rounded-md"
          onClick={onClose}
          size="icon"
          title="Close search (Esc)"
          type="button"
          variant="ghost"
        >
          <XIcon aria-hidden="true" className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}
