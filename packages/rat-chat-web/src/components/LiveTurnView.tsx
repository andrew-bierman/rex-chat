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
  const formattedOutput = useMemo(() => {
    if (tool.rawOutput === undefined) return undefined;
    return typeof tool.rawOutput === "string"
      ? tool.rawOutput
      : JSON.stringify(tool.rawOutput, null, 2);
  }, [tool.rawOutput]);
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
        formattedOutput !== undefined ||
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
          {formattedOutput !== undefined && (
            <ToolOutput errorText={undefined} output={formattedOutput} />
          )}
        </AiToolContent>
      )}
    </Tool>
  );
});

const LiveTurnStatusStrip = memo(function LiveTurnStatusStrip({
  startedAt,
  outputTokens,
}: {
  startedAt: number | null;
  outputTokens: number;
}) {
  const [elapsedMs, setElapsedMs] = useState<number>(() =>
    startedAt !== null ? Math.max(0, Date.now() - startedAt) : 0,
  );

  useEffect(() => {
    if (startedAt === null) {
      setElapsedMs(0);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    const scheduleNext = (currentElapsed: number) => {
      if (cancelled) return;
      // Under 10s `formatDuration` shows 0.1s precision; at >=10s both duration
      // and token rate change at 1s granularity.
      const delay = currentElapsed < 10_000 ? 250 : 1_000;
      timer = setTimeout(tick, delay);
    };

    const tick = () => {
      if (cancelled) return;
      if (typeof document !== "undefined" && document.hidden) {
        scheduleNext(10_000);
        return;
      }
      const nextElapsed = Math.max(0, Date.now() - startedAt);
      setElapsedMs(nextElapsed);
      scheduleNext(nextElapsed);
    };

    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && !document.hidden) {
        if (timer !== null) clearTimeout(timer);
        tick();
      }
    };

    tick();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [startedAt]);

  const tokenRate =
    startedAt !== null ? formatTokenRate(outputTokens, elapsedMs) : null;

  return (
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
      {outputTokens > 0 && (
        <Badge
          className="rounded px-1.5 py-0 font-mono text-[10px] font-normal text-muted-foreground"
          variant="outline"
        >
          {formatTokenCount(outputTokens)}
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
  );
});

export const LiveTurnView = memo(function LiveTurnView({
  liveTurn,
  startedAt = null,
}: LiveTurnViewProps) {
  const liveUsage = useMemo(() => summarizeLiveTurnUsage(liveTurn), [liveTurn]);
  const joinedThoughts = useMemo(
    () => (liveTurn.thoughts.length > 0 ? liveTurn.thoughts.join("\n\n") : ""),
    [liveTurn.thoughts],
  );

  return (
    <Message from="assistant">
      {(startedAt !== null || liveUsage.outputTokens > 0) && (
        <LiveTurnStatusStrip
          outputTokens={liveUsage.outputTokens}
          startedAt={startedAt}
        />
      )}
      <MessageContent className="w-full min-w-0 space-y-2.5 break-words [overflow-wrap:anywhere]">
        {joinedThoughts && (
          <Reasoning defaultOpen isStreaming>
            <ReasoningTrigger />
            <ReasoningContent>{joinedThoughts}</ReasoningContent>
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
