import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ChevronDownIcon, ChevronUpIcon, SearchIcon, XIcon } from "lucide-react";
import type { RefObject } from "react";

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

  return (
    <div className="rat-glass-surface z-10 border-x-0 border-t-0 px-2.5 py-1.5 sm:px-3.5">
      <div className="mx-auto flex w-full max-w-3xl items-center gap-1.5 sm:gap-2">
        <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <Input
          aria-label="Filter transcript turns"
          className="h-7 flex-1 border-0 bg-transparent px-1 text-xs shadow-none focus-visible:ring-0"
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && matchCount > 0) {
              e.preventDefault();
              onStepMatch(e.shiftKey ? "prev" : "next");
            }
          }}
          placeholder="Filter turns by prompt, reply, file, or diff… (Enter to jump)"
          ref={inputRef}
          value={query}
        />
        {hasQuery && (
          <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
            {activeMatchPosition !== null
              ? `${activeMatchPosition + 1}/${matchCount} (${totalCount})`
              : `${matchCount}/${totalCount}`}
          </span>
        )}
        {hasQuery && matchCount > 0 && (
          <div className="flex items-center gap-0.5">
            <Button
              aria-label="Previous matching turn"
              className="size-6 rounded-md"
              onClick={() => onStepMatch("prev")}
              size="icon"
              title="Previous match (Shift+Enter)"
              type="button"
              variant="ghost"
            >
              <ChevronUpIcon className="size-3.5" />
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
              <ChevronDownIcon className="size-3.5" />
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
          <XIcon className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}
