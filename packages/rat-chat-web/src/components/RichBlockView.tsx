import { imageDimensions, MAX_IMAGE_DIMENSION } from "@/api/attachments";
import type { RichEntry, ToolContent } from "@/api/types";
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from "@/components/ai-elements/reasoning";
import {
  Tool,
  ToolContent as AiToolContent,
  ToolHeader,
  ToolOutput,
} from "@/components/ai-elements/tool";
import { CheckIcon, CopyIcon, FileCode2Icon, Link2Icon } from "lucide-react";
import { useState } from "react";
import { CopyButton } from "./CopyButton";
import { MarkdownMessage } from "./MarkdownMessage";

function CopyableUriPill({ label, uri }: { label?: string; uri?: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    const target = uri || label;
    if (!target || typeof navigator === "undefined" || !navigator.clipboard) return;
    navigator.clipboard.writeText(target).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => {
        // Clipboard access denied (no permission, or not a secure context).
        setCopied(false);
      },
    );
  };

  return (
    <button
      className="rat-glass-surface inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs text-foreground hover:bg-accent/60 transition-colors cursor-pointer"
      onClick={handleCopy}
      title={uri ? `Copy ${uri}` : "Copy reference"}
      type="button"
    >
      <Link2Icon className="size-3.5 text-muted-foreground shrink-0" />
      <span className="font-medium">{label || "File reference"}</span>
      {uri && <span className="font-mono text-[11px] text-muted-foreground truncate max-w-[260px]">{uri}</span>}
      {copied ? (
        <CheckIcon className="size-3 text-emerald-500 shrink-0" />
      ) : (
        <CopyIcon className="size-3 text-muted-foreground shrink-0" />
      )}
    </button>
  );
}

export function ToolContentDiff({ tool }: { tool: ToolContent }) {
  const diffText = [tool.oldText, tool.newText].filter(Boolean).join("\n→\n");
  return (
    <Tool className="rat-glass-surface rounded-lg overflow-hidden" defaultOpen={Boolean(diffText)}>
      <ToolHeader
        state="output-available"
        title={tool.path ? `Tool ${tool.type} · ${tool.path}` : `Tool ${tool.type}`}
        type="tool-invocation"
      />
      {diffText && (
        <AiToolContent>
          <ToolOutput errorText={undefined} output={diffText} />
        </AiToolContent>
      )}
    </Tool>
  );
}

export function RichBlockView({
  entry,
  isStreaming = false,
}: {
  entry: RichEntry;
  isStreaming?: boolean;
}) {
  if (entry.notice) {
    return (
      <p className="text-xs text-muted-foreground italic">{entry.notice}</p>
    );
  }

  if (entry.tool_content) {
    return <ToolContentDiff tool={entry.tool_content} />;
  }

  const block = entry.content;
  if (!block) return null;

  if (block.type === "text" && typeof block.text === "string") {
    if (entry.source === "thought") {
      return (
        <Reasoning defaultOpen={isStreaming} isStreaming={isStreaming}>
          <ReasoningTrigger />
          <ReasoningContent>{block.text}</ReasoningContent>
        </Reasoning>
      );
    }
    if (entry.source === "tool") {
      return (
        <div className="rat-glass-surface group/pre relative rounded-md">
          <CopyButton
            className="absolute right-1.5 top-1.5 opacity-0 group-hover/pre:opacity-100 focus-visible:opacity-100 transition-opacity"
            label="Copy tool output"
            text={block.text}
          />
          <pre className="overflow-x-auto p-3 pr-9 font-mono text-xs text-foreground">
            {block.text}
          </pre>
        </div>
      );
    }
    return <MarkdownMessage text={block.text} />;
  }

  if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
    const dims = imageDimensions(block.data, block.mimeType);
    if (!dims || dims.some((d) => d < 1 || d > MAX_IMAGE_DIMENSION)) {
      return (
        <p className="text-xs text-muted-foreground">Image unavailable</p>
      );
    }
    return (
      <img
        alt={entry.source === "user" ? "Attached image" : "Agent image"}
        className="max-h-80 max-w-full rounded-lg border border-border object-contain"
        height={dims[1]}
        src={`data:${block.mimeType};base64,${block.data}`}
        width={dims[0]}
      />
    );
  }

  if (block.type === "resource_link") {
    return (
      <CopyableUriPill
        label={typeof block.name === "string" ? block.name : "File reference"}
        uri={typeof block.uri === "string" ? block.uri : undefined}
      />
    );
  }

  if (block.type === "resource") {
    const resource = (block.resource as { uri?: string; text?: string } | undefined) ?? block;
    const uri = typeof resource.uri === "string" ? resource.uri : undefined;
    const text = typeof resource.text === "string" ? resource.text : undefined;
    return (
      <div className="rat-glass-surface rounded-lg p-2.5 space-y-2">
        <div className="flex items-center justify-between gap-1.5 text-xs text-muted-foreground">
          <div className="flex min-w-0 items-center gap-1.5">
            <FileCode2Icon className="size-3.5 shrink-0" />
            <span className="font-mono truncate">{uri || "Embedded file"}</span>
          </div>
          {text !== undefined && <CopyButton label="Copy file content" text={text} />}
        </div>
        {text !== undefined && (
          <pre className="max-h-56 overflow-auto rounded bg-muted/60 p-2 font-mono text-xs text-foreground">
            {text}
          </pre>
        )}
      </div>
    );
  }

  return (
    <p className="text-xs text-muted-foreground">
      Unsupported content: {String(block.type)}
    </p>
  );
}
