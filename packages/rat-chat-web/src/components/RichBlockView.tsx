import { imageDimensions, MAX_IMAGE_DIMENSION } from "@/api/attachments";
import type { RichEntry, ToolContent } from "@/api/types";
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from "@/components/ai-elements/reasoning";
import { Badge } from "@/components/ui/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  FileCode2Icon,
  Link2Icon,
  TerminalSquareIcon,
} from "lucide-react";
import { memo, useMemo, useState } from "react";
import { languageFromPath } from "@/lib/code-highlight";
import { CopyButton } from "./CopyButton";
import { DiffView } from "./DiffView";
import { MarkdownCodeBlock } from "./MarkdownCodeBlock";
import { MarkdownMessage } from "./MarkdownMessage";
import {
  shouldAutoCollapseTool,
  summarizeToolText,
  useGlobalToolExpand,
} from "./tool-block-state";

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
  return <DiffView tool={tool} />;
}

const ToolOutputBlock = memo(function ToolOutputBlock({
  text,
  isStreaming,
}: {
  text: string;
  isStreaming: boolean;
}) {
  const summary = useMemo(() => summarizeToolText(text), [text]);
  const defaultOpen = !shouldAutoCollapseTool(summary.lineCount, isStreaming);
  const [open, setOpen] = useGlobalToolExpand(defaultOpen);

  return (
    <Collapsible
      className="rat-glass-surface group/tool not-prose w-full overflow-hidden rounded-lg border"
      onOpenChange={setOpen}
      open={open}
    >
      <div className="flex items-center justify-between gap-2 px-3 py-1.5">
        <CollapsibleTrigger className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer">
          <TerminalSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="text-xs font-medium text-foreground">Tool output</span>
          <Badge
            className="rounded px-1.5 py-0 font-mono text-[10px] font-normal"
            variant="secondary"
          >
            {summary.lineCount} {summary.lineCount === 1 ? "line" : "lines"}
          </Badge>
          <Badge
            className="hidden sm:inline-flex rounded px-1.5 py-0 font-mono text-[10px] font-normal"
            variant="outline"
          >
            {summary.formattedSize}
          </Badge>
          {!open && summary.preview && (
            <span className="hidden md:inline truncate font-mono text-[11px] text-muted-foreground">
              {summary.preview}
            </span>
          )}
          <ChevronDownIcon className="ml-auto size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]/tool:rotate-180" />
        </CollapsibleTrigger>
        <CopyButton label="Copy tool output" text={text} />
      </div>
      <CollapsibleContent className="border-t border-border/60 bg-background/40">
        <pre className="max-h-96 overflow-auto p-3 font-mono text-xs text-foreground">
          {text}
        </pre>
      </CollapsibleContent>
    </Collapsible>
  );
});

export const RichBlockView = memo(function RichBlockView({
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
      return <ToolOutputBlock isStreaming={isStreaming} text={block.text} />;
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
    const language = languageFromPath(uri);
    return (
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-1.5 px-0.5 text-xs text-muted-foreground">
          <div className="flex min-w-0 items-center gap-1.5">
            <FileCode2Icon className="size-3.5 shrink-0" />
            <span className="font-mono truncate">{uri || "Embedded file"}</span>
          </div>
          {text === undefined && uri && <CopyButton label="Copy file URI" text={uri} />}
        </div>
        {text !== undefined && (
          <MarkdownCodeBlock code={text} language={language} />
        )}
      </div>
    );
  }

  return (
    <p className="text-xs text-muted-foreground">
      Unsupported content: {String(block.type)}
    </p>
  );
});
