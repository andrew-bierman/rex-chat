import { Message, MessageContent } from "@/components/ai-elements/message";
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from "@/components/ai-elements/reasoning";
import { Shimmer } from "@/components/ai-elements/shimmer";
import {
  Tool,
  ToolContent as AiToolContent,
  ToolHeader,
  ToolInput,
  ToolOutput,
} from "@/components/ai-elements/tool";
import { Badge } from "@/components/ui/badge";
import { ClockIcon } from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";
import { mapToolStatusToPartState, type LiveTurnView as LiveTurnData } from "./chat-state";
import { MarkdownMessage } from "./MarkdownMessage";
import { RichBlockView, ToolContentDiff } from "./RichBlockView";
import { useGlobalToolExpand } from "./tool-block-state";
import {
  formatDuration,
  formatTokenCount,
  formatTokenRate,
  summarizeLiveTurnUsage,
} from "./turn-metrics";

export interface LiveTurnViewProps {
  liveTurn: LiveTurnData;
  startedAt?: number | null;
}

const LiveToolItem = memo(function LiveToolItem({
  tool,
}: {
  tool: LiveTurnData["tools"][number];
}) {
  const [open, setOpen] = useGlobalToolExpand(true);
  return (
    <Tool
      className="rat-glass-surface group rounded-lg overflow-hidden"
      onOpenChange={setOpen}
      open={open}
    >
      <ToolHeader
        state={mapToolStatusToPartState(tool.status)}
        title={tool.title}
        type="tool-invocation"
      />
      {(tool.rawInput !== undefined ||
        tool.rawOutput !== undefined ||
        (tool.content && tool.content.length > 0)) && (
        <AiToolContent>
          {tool.rawInput !== undefined && (
            <ToolInput input={tool.rawInput} />
          )}
          {tool.content?.map((tc, tcIdx) => (
            <ToolContentDiff
              key={`${tool.tool_call_id}-tc-${tcIdx}`}
              tool={tc}
            />
          ))}
          {tool.rawOutput !== undefined && (
            <ToolOutput
              errorText={undefined}
              output={
                typeof tool.rawOutput === "string"
                  ? tool.rawOutput
                  : JSON.stringify(tool.rawOutput, null, 2)
              }
            />
          )}
        </AiToolContent>
      )}
    </Tool>
  );
});

export const LiveTurnView = memo(function LiveTurnView({
  liveTurn,
  startedAt = null,
}: LiveTurnViewProps) {
  const [elapsedMs, setElapsedMs] = useState<number>(() =>
    startedAt !== null ? Math.max(0, Date.now() - startedAt) : 0,
  );

  useEffect(() => {
    if (startedAt === null) {
      setElapsedMs(0);
      return;
    }
    const tick = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      setElapsedMs(Math.max(0, Date.now() - startedAt));
    };
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [startedAt]);

  const liveUsage = useMemo(() => summarizeLiveTurnUsage(liveTurn), [liveTurn]);
  const tokenRate =
    startedAt !== null ? formatTokenRate(liveUsage.outputTokens, elapsedMs) : null;

  return (
    <Message from="assistant">
      {(startedAt !== null || liveUsage.outputTokens > 0) && (
        <div
          aria-live="off"
          className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground"
        >
          <span className="inline-flex items-center gap-1 font-medium text-foreground/80">
            <span className="inline-block size-1.5 rounded-full bg-emerald-500 animate-pulse" />
            Live
          </span>
          {startedAt !== null && (
            <Badge
              className="inline-flex items-center gap-1 rounded px-1.5 py-0 font-mono text-[10px] font-normal text-muted-foreground"
              variant="outline"
            >
              <ClockIcon className="size-2.5 shrink-0" />
              {formatDuration(elapsedMs)}
            </Badge>
          )}
          {liveUsage.outputTokens > 0 && (
            <Badge
              className="rounded px-1.5 py-0 font-mono text-[10px] font-normal text-muted-foreground"
              variant="outline"
            >
              {formatTokenCount(liveUsage.outputTokens)}
            </Badge>
          )}
          {tokenRate && (
            <Badge
              className="hidden sm:inline-flex rounded px-1.5 py-0 font-mono text-[10px] font-normal text-muted-foreground"
              variant="secondary"
            >
              {tokenRate}
            </Badge>
          )}
        </div>
      )}
      <MessageContent className="w-full min-w-0 space-y-2.5 break-words [overflow-wrap:anywhere]">
        {liveTurn.thoughts.length > 0 && (
          <Reasoning defaultOpen isStreaming>
            <ReasoningTrigger />
            <ReasoningContent>
              {liveTurn.thoughts.join("\n\n")}
            </ReasoningContent>
          </Reasoning>
        )}

        {liveTurn.tools.map((tool) => (
          <LiveToolItem key={tool.tool_call_id} tool={tool} />
        ))}

        {liveTurn.richBlocks.map((entry, idx) => (
          <RichBlockView
            entry={entry}
            isStreaming
            key={`live-block-${idx}`}
          />
        ))}

        {liveTurn.assistantText ? (
          <MarkdownMessage text={liveTurn.assistantText} />
        ) : (
          liveTurn.thoughts.length === 0 &&
          liveTurn.tools.length === 0 &&
          liveTurn.richBlocks.length === 0 && (
            <Shimmer className="text-sm" duration={1.5}>
              Working…
            </Shimmer>
          )
        )}

        {liveTurn.dropped && (
          <p className="text-xs text-muted-foreground italic">
            Earlier live updates omitted.
          </p>
        )}
      </MessageContent>
    </Message>
  );
});
