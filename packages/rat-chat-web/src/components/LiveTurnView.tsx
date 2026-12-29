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
import { memo } from "react";
import { mapToolStatusToPartState, type LiveTurnView as LiveTurnData } from "./chat-state";
import { MarkdownMessage } from "./MarkdownMessage";
import { RichBlockView, ToolContentDiff } from "./RichBlockView";
import { useGlobalToolExpand } from "./tool-block-state";

export interface LiveTurnViewProps {
  liveTurn: LiveTurnData;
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
}: LiveTurnViewProps) {
  return (
    <Message from="assistant">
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
