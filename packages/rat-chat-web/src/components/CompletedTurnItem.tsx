import type { CompletedTurn, RichEntry } from "@/api/types";
import { Message, MessageActions, MessageContent } from "@/components/ai-elements/message";
import { Badge } from "@/components/ui/badge";
import { ClockIcon } from "lucide-react";
import { memo, useMemo } from "react";
import { CopyButton } from "./CopyButton";
import { MarkdownMessage } from "./MarkdownMessage";
import { RichBlockView } from "./RichBlockView";
import { summarizeTurnMetrics } from "./tool-block-state";
import {
  formatDuration,
  formatTokenCount,
  summarizeTurnUsage,
} from "./turn-metrics";

function extractRichEntriesText(entries: RichEntry[] | undefined, includeThoughts: boolean): string {
  if (!entries?.length) return "";
  const parts: string[] = [];
  for (const entry of entries) {
    if (!includeThoughts && entry.source === "thought") continue;
    if (entry.content?.type === "text" && typeof entry.content.text === "string") {
      parts.push(entry.content.text);
    }
  }
  return parts.join("\n\n").trim();
}

export function extractTurnCopyText(turn: CompletedTurn, role: "user" | "assistant"): string {
  if (role === "user") {
    const richText = extractRichEntriesText(turn.content?.prompt, false);
    return [turn.prompt, richText].filter((s) => Boolean(s && s.trim())).join("\n\n").trim();
  }
  const richText = extractRichEntriesText(turn.content?.reply, false);
  return richText || (turn.reply ?? "").trim();
}

export function normalizeUserPromptEntries(
  entries: RichEntry[] | undefined,
): RichEntry[] | undefined {
  if (!entries?.length) return undefined;
  let needsCopy = false;
  for (let i = 0; i < entries.length; i += 1) {
    if (entries[i].source !== "user") {
      needsCopy = true;
      break;
    }
  }
  if (!needsCopy) return entries;
  return entries.map((entry) =>
    entry.source === "user"
      ? entry
      : {
          source: "user",
          content: entry.content,
          tool_content: entry.tool_content,
          notice: entry.notice,
        },
  );
}

export interface CompletedTurnItemProps {
  turn: CompletedTurn;
  index: number;
  isFocused?: boolean;
  durationMs?: number | null;
}

export const CompletedTurnItem = memo(function CompletedTurnItem({
  turn,
  index,
  isFocused = false,
  durationMs = null,
}: CompletedTurnItemProps) {
  const hasPrompt = Boolean(turn.prompt || (turn.content?.prompt?.length ?? 0) > 0);
  const hasReply = Boolean(turn.reply || (turn.content?.reply?.length ?? 0) > 0);
  const userCopyText = useMemo(
    () => (hasPrompt ? extractTurnCopyText(turn, "user") : ""),
    [turn, hasPrompt],
  );
  const assistantCopyText = useMemo(
    () => (hasReply ? extractTurnCopyText(turn, "assistant") : ""),
    [turn, hasReply],
  );
  const userPromptEntries = useMemo(
    () => normalizeUserPromptEntries(turn.content?.prompt),
    [turn.content?.prompt],
  );
  const metrics = useMemo(() => summarizeTurnMetrics(turn), [turn]);
  const usage = useMemo(
    () => summarizeTurnUsage(turn, durationMs),
    [turn, durationMs],
  );
  const tokenBreakdown = useMemo(() => {
    const parts: string[] = [];
    if (usage.promptTokens > 0) parts.push(`prompt ${formatTokenCount(usage.promptTokens)}`);
    if (usage.replyTokens > 0) parts.push(`reply ${formatTokenCount(usage.replyTokens)}`);
    if (usage.thoughtTokens > 0) parts.push(`thinking ${formatTokenCount(usage.thoughtTokens)}`);
    if (usage.toolTokens > 0) parts.push(`tools ${formatTokenCount(usage.toolTokens)}`);
    return parts.join(" · ");
  }, [usage]);

  return (
    <div
      className={`flex flex-col gap-3 sm:gap-4 rounded-xl transition-shadow ${
        isFocused ? "ring-2 ring-primary/50 ring-offset-2 ring-offset-background p-1.5 -m-1.5" : ""
      }`}
      data-turn-index={index}
    >
      <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
        <Badge
          className="rounded px-1.5 py-0 font-mono text-[10px] font-normal text-muted-foreground"
          variant="outline"
        >
          #{index + 1}
        </Badge>
        {metrics.tools > 0 && (
          <Badge className="rounded px-1.5 py-0 text-[10px] font-normal" variant="secondary">
            {metrics.tools} {metrics.tools === 1 ? "tool" : "tools"}
          </Badge>
        )}
        {metrics.diffs > 0 && (
          <Badge className="rounded px-1.5 py-0 text-[10px] font-normal" variant="secondary">
            {metrics.diffs} {metrics.diffs === 1 ? "diff" : "diffs"}
          </Badge>
        )}
        {metrics.thoughts > 0 && (
          <Badge className="rounded px-1.5 py-0 text-[10px] font-normal" variant="secondary">
            {metrics.thoughts} {metrics.thoughts === 1 ? "thought" : "thoughts"}
          </Badge>
        )}
        {metrics.attachments > 0 && (
          <Badge className="rounded px-1.5 py-0 text-[10px] font-normal" variant="secondary">
            {metrics.attachments} {metrics.attachments === 1 ? "attachment" : "attachments"}
          </Badge>
        )}
        {usage.codeBlocks > 0 && (
          <Badge className="rounded px-1.5 py-0 text-[10px] font-normal" variant="secondary">
            {usage.codeBlocks} {usage.codeBlocks === 1 ? "code block" : "code blocks"}
          </Badge>
        )}
        {usage.durationMs !== null && (
          <Badge
            className="inline-flex items-center gap-1 rounded px-1.5 py-0 font-mono text-[10px] font-normal text-muted-foreground"
            title={`Turn duration: ${formatDuration(usage.durationMs)}`}
            variant="outline"
          >
            <ClockIcon className="size-2.5 shrink-0" />
            {formatDuration(usage.durationMs)}
          </Badge>
        )}
        {usage.totalTokens > 0 && (
          <Badge
            className="rounded px-1.5 py-0 font-mono text-[10px] font-normal text-muted-foreground"
            title={tokenBreakdown ? `Estimated tokens: ${tokenBreakdown}` : "Estimated tokens"}
            variant="outline"
          >
            {formatTokenCount(usage.totalTokens)}
          </Badge>
        )}
      </div>
      {hasPrompt && (
        <Message from="user">
          <MessageContent className="rat-glass-surface rounded-[10px] px-2.5 py-2 sm:px-3.5 sm:py-2.5 break-words [overflow-wrap:anywhere]">
            {turn.prompt && (
              <p className="whitespace-pre-wrap text-sm">{turn.prompt}</p>
            )}
            {userPromptEntries?.map((entry, entryIdx) => (
              <RichBlockView
                entry={entry}
                key={`p-${index}-${entryIdx}`}
              />
            ))}
          </MessageContent>
          {userCopyText && (
            <MessageActions className="ml-auto opacity-100 sm:opacity-0 sm:group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
              <CopyButton label="Copy prompt" text={userCopyText} />
            </MessageActions>
          )}
        </Message>
      )}

      {hasReply && (
        <Message from="assistant">
          <MessageContent className="w-full min-w-0 space-y-2.5 break-words [overflow-wrap:anywhere]">
            {turn.content?.reply?.length ? (
              turn.content.reply.map((entry, entryIdx) => (
                <RichBlockView entry={entry} key={`r-${index}-${entryIdx}`} />
              ))
            ) : (
              <MarkdownMessage text={turn.reply} />
            )}
          </MessageContent>
          {assistantCopyText && (
            <MessageActions className="opacity-100 sm:opacity-0 sm:group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
              <CopyButton label="Copy response" text={assistantCopyText} />
            </MessageActions>
          )}
        </Message>
      )}
    </div>
  );
});
