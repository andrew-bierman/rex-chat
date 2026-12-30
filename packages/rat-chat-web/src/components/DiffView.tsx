import type { ToolContent } from "@/api/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  highlightCodeCached,
  languageFromPath,
  type HighlightTokenKind,
} from "@/lib/code-highlight";
import {
  computeLineDiff,
  formatUnifiedDiffText,
  pairSplitDiffLines,
  type DiffLine,
} from "@/lib/diff-cache";
import {
  ChevronDownIcon,
  Columns2Icon,
  FileDiffIcon,
  Rows3Icon,
  UnfoldVerticalIcon,
  WrapTextIcon,
} from "lucide-react";
import { memo, useMemo, useState } from "react";
import { CopyButton } from "./CopyButton";
import { useGlobalToolExpand } from "./tool-block-state";

const TOKEN_CLASS: Record<HighlightTokenKind, string> = {
  plain: "",
  keyword: "rat-tok-kw",
  string: "rat-tok-str",
  number: "rat-tok-num",
  comment: "rat-tok-com",
  type: "rat-tok-type",
  function: "rat-tok-fn",
  property: "rat-tok-prop",
  operator: "rat-tok-op",
  punctuation: "rat-tok-punc",
  add: "rat-tok-add",
  remove: "rat-tok-del",
  hunk: "rat-tok-hunk",
};

function renderLineContent(line: DiffLine, language?: string) {
  if (line.inlineSpans && line.inlineSpans.length > 0) {
    const highlightBg =
      line.kind === "add"
        ? "bg-emerald-500/30 dark:bg-emerald-400/28 rounded-[2px]"
        : "bg-rose-500/30 dark:bg-rose-400/28 rounded-[2px]";
    return line.inlineSpans.map((span, idx) =>
      span.changed ? (
        <mark className={`bg-transparent text-inherit ${highlightBg}`} key={idx}>
          {span.text}
        </mark>
      ) : (
        <span key={idx}>{span.text}</span>
      ),
    );
  }

  if (language && line.text) {
    const tokens = highlightCodeCached(line.text, language).lines[0];
    if (tokens && tokens.length > 0) {
      return tokens.map((tok, idx) =>
        tok.kind === "plain" ? (
          tok.text
        ) : (
          <span className={TOKEN_CLASS[tok.kind]} key={idx}>
            {tok.text}
          </span>
        ),
      );
    }
  }

  return line.text || " ";
}

function DiffLineRow({
  line,
  language,
  wrapped,
}: {
  line: DiffLine;
  language?: string;
  wrapped: boolean;
}) {
  const rowBg =
    line.kind === "add"
      ? "bg-emerald-500/12 text-emerald-950 dark:text-emerald-100"
      : line.kind === "remove"
        ? "bg-rose-500/12 text-rose-950 dark:text-rose-100"
        : "text-foreground/85";
  const marker =
    line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " ";
  const markerColor =
    line.kind === "add"
      ? "text-emerald-600 dark:text-emerald-400"
      : line.kind === "remove"
        ? "text-rose-600 dark:text-rose-400"
        : "text-muted-foreground/60";

  return (
    <div className={`flex font-mono text-[11px] leading-[1.45] ${rowBg}`}>
      <span className="w-8 shrink-0 select-none px-1 text-right text-[10px] text-muted-foreground/55">
        {line.oldLine ?? ""}
      </span>
      <span className="w-8 shrink-0 select-none border-r border-border/50 px-1 text-right text-[10px] text-muted-foreground/55">
        {line.newLine ?? ""}
      </span>
      <span className={`w-4 shrink-0 select-none text-center font-semibold ${markerColor}`}>
        {marker}
      </span>
      <span
        className={
          wrapped
            ? "min-w-0 flex-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere] px-1.5"
            : "min-w-0 flex-1 whitespace-pre px-1.5"
        }
      >
        {renderLineContent(line, language)}
      </span>
    </div>
  );
}

function SplitDiffCell({
  line,
  side,
  language,
  wrapped,
}: {
  line: DiffLine | null;
  side: "left" | "right";
  language?: string;
  wrapped: boolean;
}) {
  if (!line) {
    return (
      <div className="flex min-w-0 flex-1 bg-muted/25 font-mono text-[11px] leading-[1.45]">
        <span className="w-8 shrink-0 select-none border-r border-border/40 px-1 text-right text-[10px]" />
        <span className="min-w-0 flex-1 px-1.5">&nbsp;</span>
      </div>
    );
  }

  const rowBg =
    line.kind === "add"
      ? "bg-emerald-500/12 text-emerald-950 dark:text-emerald-100"
      : line.kind === "remove"
        ? "bg-rose-500/12 text-rose-950 dark:text-rose-100"
        : "text-foreground/85";
  const lineNumber = side === "left" ? line.oldLine : line.newLine;

  return (
    <div className={`flex min-w-0 flex-1 font-mono text-[11px] leading-[1.45] ${rowBg}`}>
      <span className="w-8 shrink-0 select-none border-r border-border/50 px-1 text-right text-[10px] text-muted-foreground/55">
        {lineNumber ?? ""}
      </span>
      <span
        className={
          wrapped
            ? "min-w-0 flex-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere] px-1.5"
            : "min-w-0 flex-1 whitespace-pre overflow-x-auto px-1.5"
        }
      >
        {renderLineContent(line, language)}
      </span>
    </div>
  );
}

export const DiffView = memo(function DiffView({ tool }: { tool: ToolContent }) {
  const [expandedGaps, setExpandedGaps] = useState<Record<number, boolean>>({});
  const [splitView, setSplitView] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const hasContent = Boolean(tool.oldText || tool.newText);
  const language = useMemo(() => languageFromPath(tool.path), [tool.path]);

  const diff = useMemo(
    () =>
      hasContent
        ? computeLineDiff(tool.oldText, tool.newText)
        : { lines: [], segments: [], added: 0, removed: 0, truncated: false },
    [hasContent, tool.oldText, tool.newText],
  );

  const copyText = useMemo(
    () => (hasContent ? formatUnifiedDiffText(diff, tool.path) : ""),
    [diff, hasContent, tool.path],
  );

  const title = tool.path ? `${tool.type} · ${tool.path}` : `Tool ${tool.type}`;
  const defaultOpen = hasContent && diff.lines.length <= 120;
  const [open, setOpen] = useGlobalToolExpand(defaultOpen);

  return (
    <Collapsible
      className="rat-glass-surface group not-prose w-full overflow-hidden rounded-lg border"
      onOpenChange={setOpen}
      open={open}
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <CollapsibleTrigger className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer">
          <FileDiffIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate font-mono text-xs font-medium">{title}</span>
          {diff.added > 0 && (
            <Badge
              className="rounded px-1.5 py-0 font-mono text-[10px] bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
              variant="outline"
            >
              +{diff.added}
            </Badge>
          )}
          {diff.removed > 0 && (
            <Badge
              className="rounded px-1.5 py-0 font-mono text-[10px] bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30"
              variant="outline"
            >
              -{diff.removed}
            </Badge>
          )}
          <ChevronDownIcon className="ml-auto size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]/tool:rotate-180 group-data-[state=open]:rotate-180" />
        </CollapsibleTrigger>
        <div className="flex shrink-0 items-center gap-0.5">
          {hasContent && open && (
            <>
              <Button
                aria-label={splitView ? "Switch to unified diff" : "Switch to split diff"}
                aria-pressed={splitView}
                className="hidden sm:inline-flex size-6 rounded"
                onClick={() => setSplitView((prev) => !prev)}
                size="icon"
                title={splitView ? "Unified diff view" : "Side-by-side split diff view"}
                type="button"
                variant={splitView ? "secondary" : "ghost"}
              >
                {splitView ? (
                  <Rows3Icon className="size-3.5" />
                ) : (
                  <Columns2Icon className="size-3.5" />
                )}
              </Button>
              <Button
                aria-label={wrapped ? "Disable diff word wrap" : "Enable diff word wrap"}
                aria-pressed={wrapped}
                className="size-6 rounded"
                onClick={() => setWrapped((prev) => !prev)}
                size="icon"
                title={wrapped ? "Word wrap: on" : "Word wrap: off"}
                type="button"
                variant={wrapped ? "secondary" : "ghost"}
              >
                <WrapTextIcon className="size-3.5" />
              </Button>
            </>
          )}
          {copyText && <CopyButton label="Copy diff" text={copyText} />}
        </div>
      </div>

      {hasContent && (
        <CollapsibleContent className="border-t border-border/60 bg-background/40">
          <div className={`max-h-96 py-1 ${wrapped ? "overflow-y-auto overflow-x-hidden" : "overflow-auto"}`}>
            {diff.segments.map((segment, segIdx) => {
              if (segment.kind === "gap" && !expandedGaps[segIdx]) {
                return (
                  <button
                    className="flex w-full items-center justify-center gap-1.5 border-y border-border/40 bg-muted/40 py-1 font-mono text-[11px] text-muted-foreground hover:bg-muted/70 hover:text-foreground transition-colors cursor-pointer"
                    key={`gap-${segIdx}`}
                    onClick={() =>
                      setExpandedGaps((prev) => ({ ...prev, [segIdx]: true }))
                    }
                    type="button"
                  >
                    <UnfoldVerticalIcon className="size-3" />
                    <span>Show {segment.lines.length} unchanged lines</span>
                  </button>
                );
              }
              if (splitView) {
                const rows = pairSplitDiffLines(segment.lines);
                return rows.map((row, rowIdx) => (
                  <div
                    className="flex divide-x divide-border/50"
                    key={`split-${segIdx}-${rowIdx}`}
                  >
                    <SplitDiffCell
                      language={language}
                      line={row.left}
                      side="left"
                      wrapped={wrapped}
                    />
                    <SplitDiffCell
                      language={language}
                      line={row.right}
                      side="right"
                      wrapped={wrapped}
                    />
                  </div>
                ));
              }
              return segment.lines.map((line, lineIdx) => (
                <DiffLineRow
                  key={`line-${segIdx}-${lineIdx}`}
                  language={language}
                  line={line}
                  wrapped={wrapped}
                />
              ));
            })}
            {diff.truncated && (
              <p className="border-t border-border/40 px-3 py-1.5 text-[11px] text-muted-foreground italic">
                Large edit rendered without line-by-line LCS alignment.
              </p>
            )}
          </div>
        </CollapsibleContent>
      )}
    </Collapsible>
  );
});
