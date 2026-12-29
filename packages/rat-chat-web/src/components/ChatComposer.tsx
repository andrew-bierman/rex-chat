import {
  canAddAttachment,
  estimatePayloadBytes,
  readImageAttachment,
  readTextAttachment,
  totalAttachmentBytes,
} from "@/api/attachments";
import type { Capabilities, ChatState, DraftAttachment } from "@/api/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  ArrowUpIcon,
  FileTextIcon,
  ImageIcon,
  Link2Icon,
  PlusIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import {
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  useRef,
  useState,
} from "react";
import { canSendPrompt, canStopTurn, isTrustedClick } from "./chat-state";
import { canStepHistoryFromTextarea } from "./prompt-history";

export interface ChatComposerProps {
  state: ChatState | null;
  text: string;
  onTextChange: (value: string) => void;
  attachments: DraftAttachment[];
  onAddAttachment: (item: DraftAttachment) => void;
  onRemoveAttachment: (index: number) => void;
  writing: boolean;
  awaitingSend: boolean;
  uncertain: boolean;
  onNotice: (message: string) => void;
  onSend: () => void;
  onStop: () => void;
  onStepHistory?: (direction: "up" | "down") => boolean;
}

export function ChatComposer({
  state,
  text,
  onTextChange,
  attachments,
  onAddAttachment,
  onRemoveAttachment,
  writing,
  awaitingSend,
  uncertain,
  onNotice,
  onSend,
  onStop,
  onStepHistory,
}: ChatComposerProps) {
  const [referenceInput, setReferenceInput] = useState("");
  const [showRefInput, setShowRefInput] = useState(false);
  const [readingAttachments, setReadingAttachments] = useState(0);

  const textFileRef = useRef<HTMLInputElement>(null);
  const imageFileRef = useRef<HTMLInputElement>(null);

  const caps: Capabilities = state?.capabilities ?? {
    resourceLink: false,
    embeddedContext: false,
    image: false,
  };
  const anyAttachmentCap = caps.resourceLink || caps.embeddedContext || caps.image;
  const controlsLocked = writing || awaitingSend || uncertain;
  const sendEnabled = canSendPrompt({
    state,
    text,
    attachmentsCount: attachments.length,
    writing,
    awaitingSend,
    readingAttachments,
    uncertain,
  });
  const isTurnActive = Boolean(state?.turn?.active);
  const stopEnabled = canStopTurn({ state, writing, uncertain });

  const stageAttachment = (item: DraftAttachment) => {
    const check = canAddAttachment(attachments, item.sizeBytes);
    if (!check.ok) {
      onNotice(check.reason);
      return;
    }
    onNotice("");
    onAddAttachment(item);
  };

  const handleStageReference = (event: MouseEvent<HTMLButtonElement>) => {
    if (!isTrustedClick(event.nativeEvent) || controlsLocked) return;
    const trimmed = referenceInput.trim();
    if (!trimmed) return;
    const payload = { type: "reference" as const, path: trimmed };
    stageAttachment({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      label: `Ref: ${trimmed}`,
      sizeBytes: estimatePayloadBytes(payload),
      payload,
    });
    setReferenceInput("");
    setShowRefInput(false);
  };

  const handleFileChange = async (
    event: ChangeEvent<HTMLInputElement>,
    kind: "text" | "image",
  ) => {
    const input = event.target;
    const file = input.files?.[0];
    input.value = "";
    if (!event.nativeEvent.isTrusted || !file) return;

    setReadingAttachments((n) => n + 1);
    try {
      const item =
        kind === "text"
          ? await readTextAttachment(file)
          : await readImageAttachment(file);
      stageAttachment(item);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "Failed to attach file.");
    } finally {
      setReadingAttachments((n) => Math.max(0, n - 1));
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!isTrustedClick(event.nativeEvent) || !sendEnabled) return;
    onSend();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (isTrustedClick(event.nativeEvent) && sendEnabled) {
        onSend();
      }
      return;
    }

    if (
      onStepHistory &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.nativeEvent.isComposing &&
      (event.key === "ArrowUp" || event.key === "ArrowDown")
    ) {
      const direction = event.key === "ArrowUp" ? "up" : "down";
      const el = event.currentTarget;
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? 0;
      if (canStepHistoryFromTextarea(el.value, start, end, direction)) {
        if (onStepHistory(direction)) {
          event.preventDefault();
          requestAnimationFrame(() => {
            const len = el.value.length;
            el.setSelectionRange(len, len);
          });
        }
      }
    }
  };

  const totalBytes = totalAttachmentBytes(attachments);

  return (
    <div className="mx-auto w-full max-w-3xl px-2 pb-2 pt-1 sm:px-4 sm:pb-4">
      <form
        className="rat-glass-surface rounded-[10px] p-2 sm:p-2.5 transition-shadow focus-within:ring-2 focus-within:ring-ring"
        onSubmit={handleSubmit}
      >
        {attachments.length > 0 && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5 px-1">
            {attachments.map((item, idx) => (
              <Badge
                className="gap-1 rounded-md px-2 py-0.5 text-[11px] font-normal"
                key={item.id}
                variant="secondary"
              >
                <span className="max-w-[180px] truncate">{item.label}</span>
                <button
                  aria-label={`Remove ${item.label}`}
                  className="ml-0.5 rounded-sm p-0.5 hover:bg-foreground/10 disabled:opacity-50"
                  disabled={controlsLocked}
                  onClick={(e) => {
                    if (!isTrustedClick(e.nativeEvent) || controlsLocked) return;
                    onRemoveAttachment(idx);
                  }}
                  type="button"
                >
                  <XIcon className="size-3" />
                </button>
              </Badge>
            ))}
            <span className="ml-auto font-mono text-[10px] text-muted-foreground">
              {attachments.length}/8 · {Math.ceil(totalBytes / 1024)} KiB
            </span>
          </div>
        )}

        {showRefInput && caps.resourceLink && (
          <div className="mb-2 flex items-center gap-1.5 px-1">
            <Input
              className="h-7 text-xs font-mono"
              disabled={controlsLocked}
              onChange={(e) => setReferenceInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (!isTrustedClick(e.nativeEvent) || controlsLocked) return;
                  const trimmed = referenceInput.trim();
                  if (!trimmed) return;
                  const payload = { type: "reference" as const, path: trimmed };
                  stageAttachment({
                    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                    label: `Ref: ${trimmed}`,
                    sizeBytes: estimatePayloadBytes(payload),
                    payload,
                  });
                  setReferenceInput("");
                  setShowRefInput(false);
                }
              }}
              placeholder="Path or resource URI (e.g. src/main.ts)"
              value={referenceInput}
            />
            <Button
              disabled={controlsLocked || !referenceInput.trim()}
              onClick={handleStageReference}
              size="sm"
              type="button"
              variant="secondary"
            >
              <PlusIcon className="size-3.5 mr-1" />
              Add
            </Button>
          </div>
        )}

        <Textarea
          aria-label="Prompt"
          className="min-h-[44px] max-h-40 w-full resize-none border-0 bg-transparent px-1.5 py-1 text-sm shadow-none focus-visible:ring-0"
          onChange={(e) => onTextChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={
            state?.blocked
              ? "Session is blocked…"
              : isTurnActive
                ? "Agent is working…"
                : "Ask Rat anything… (Enter to send, Shift+Enter for newline)"
          }
          readOnly={writing || awaitingSend}
          rows={2}
          value={text}
        />

        <div className="mt-1.5 flex items-center justify-between gap-2 px-1">
          <div className="flex items-center gap-1">
            {anyAttachmentCap && (
              <>
                {caps.resourceLink && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        aria-label="Attach resource reference"
                        className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                        disabled={controlsLocked}
                        onClick={(e) => {
                          if (!isTrustedClick(e.nativeEvent)) return;
                          setShowRefInput((v) => !v);
                        }}
                        size="sm"
                        type="button"
                        variant="ghost"
                      >
                        <Link2Icon className="size-3.5 mr-1" />
                        Ref
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>Attach file or URI reference</TooltipContent>
                  </Tooltip>
                )}
                {caps.embeddedContext && (
                  <>
                    <input
                      accept=".txt,.md,.csv,.json,.log"
                      className="hidden"
                      onChange={(e) => void handleFileChange(e, "text")}
                      ref={textFileRef}
                      type="file"
                    />
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          aria-label="Attach text file"
                          className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                          disabled={controlsLocked}
                          onClick={(e) => {
                            if (isTrustedClick(e.nativeEvent) && !controlsLocked) {
                              textFileRef.current?.click();
                            }
                          }}
                          size="sm"
                          type="button"
                          variant="ghost"
                        >
                          <FileTextIcon className="size-3.5 mr-1" />
                          Text
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Embed UTF-8 text file (up to 64 KiB)</TooltipContent>
                    </Tooltip>
                  </>
                )}
                {caps.image && (
                  <>
                    <input
                      accept="image/png,image/jpeg"
                      className="hidden"
                      onChange={(e) => void handleFileChange(e, "image")}
                      ref={imageFileRef}
                      type="file"
                    />
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          aria-label="Attach image"
                          className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                          disabled={controlsLocked}
                          onClick={(e) => {
                            if (isTrustedClick(e.nativeEvent) && !controlsLocked) {
                              imageFileRef.current?.click();
                            }
                          }}
                          size="sm"
                          type="button"
                          variant="ghost"
                        >
                          <ImageIcon className="size-3.5 mr-1" />
                          Image
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Attach PNG or JPEG (up to 1 MiB)</TooltipContent>
                    </Tooltip>
                  </>
                )}
              </>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {isTurnActive ? (
              <Button
                aria-label="Stop generation"
                className="h-8 rounded-md px-2.5 text-xs"
                disabled={!stopEnabled}
                onClick={(e) => {
                  if (!isTrustedClick(e.nativeEvent) || !stopEnabled) return;
                  onStop();
                }}
                size="sm"
                type="button"
                variant="destructive"
              >
                <SquareIcon className="size-3 mr-1 fill-current" />
                Stop
              </Button>
            ) : (
              <Button
                aria-label="Send message"
                className="size-8 rounded-md p-0"
                disabled={!sendEnabled}
                size="icon"
                type="submit"
              >
                <ArrowUpIcon className="size-4" />
              </Button>
            )}
          </div>
        </div>
      </form>
    </div>
  );
}
