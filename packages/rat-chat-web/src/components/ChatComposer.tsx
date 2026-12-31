import {
  canAddAttachment,
  estimatePayloadBytes,
  MAX_ATTACHMENTS,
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
  PaperclipIcon,
  PlusIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import {
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { canSendPrompt, canStopTurn, isTrustedClick } from "./chat-state";
import {
  extractPastedImageFiles,
  formatDraftSizeHint,
  hasClipboardTextItem,
  stageFilesBatch,
} from "./composer-attachments";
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
  defaultShowRefInput?: boolean;
}

export function getComposerPlaceholder(state: ChatState | null): string {
  if (state?.blocked) return "Session is blocked…";
  if (state?.turn?.active) return "Agent is working…";
  return "Ask Rat anything… (Enter to send, Shift+Enter for newline)";
}

export function formatAttachmentSummary(
  attachments: Pick<DraftAttachment, "sizeBytes">[],
): { text: string; ariaLabel: string } {
  const kib = Math.ceil(totalAttachmentBytes(attachments) / 1024);
  const count = attachments.length;
  return {
    text: `${count}/${MAX_ATTACHMENTS} · ${kib} KiB`,
    ariaLabel: `${count} of ${MAX_ATTACHMENTS} attachments staged, ${kib} KiB`,
  };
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
  defaultShowRefInput = false,
}: ChatComposerProps) {
  const [referenceInput, setReferenceInput] = useState("");
  const [showRefInput, setShowRefInput] = useState(defaultShowRefInput);
  const [readingAttachments, setReadingAttachments] = useState(0);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);

  const dragDepthRef = useRef(0);
  const batchQueueRef = useRef<Promise<void>>(Promise.resolve());
  const attachmentsRef = useRef(attachments);
  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  const composerId = useId();
  const refPanelId = `${composerId}-ref-panel`;
  const promptHintId = `${composerId}-prompt-hint`;
  const attachmentsStatusId = `${composerId}-attachments-status`;

  const textFileRef = useRef<HTMLInputElement>(null);
  const imageFileRef = useRef<HTMLInputElement>(null);
  const refInputRef = useRef<HTMLInputElement>(null);
  const refToggleRef = useRef<HTMLButtonElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const caps: Capabilities = state?.capabilities ?? {
    resourceLink: false,
    embeddedContext: false,
    image: false,
  };
  const anyAttachmentCap = caps.resourceLink || caps.embeddedContext || caps.image;
  const controlsLocked = writing || awaitingSend || uncertain;
  const isBusy = writing || awaitingSend || readingAttachments > 0;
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

  useEffect(() => {
    if (showRefInput && caps.resourceLink) {
      refInputRef.current?.focus();
    }
  }, [showRefInput, caps.resourceLink]);

  const closeRefInput = (restoreFocus: "toggle" | "textarea" = "toggle") => {
    setShowRefInput(false);
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (restoreFocus === "textarea") {
          textareaRef.current?.focus();
        } else {
          refToggleRef.current?.focus();
        }
      });
    }
  };

  const stageAttachment = (item: DraftAttachment) => {
    const check = canAddAttachment(attachments, item.sizeBytes);
    if (!check.ok) {
      onNotice(check.reason);
      return;
    }
    onNotice("");
    onAddAttachment(item);
  };

  const stageReferencePath = () => {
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
    closeRefInput("textarea");
  };

  const handleStageReference = (event: MouseEvent<HTMLButtonElement>) => {
    if (!isTrustedClick(event.nativeEvent) || controlsLocked) return;
    stageReferencePath();
  };

  const handleReferenceKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopPropagation();
      closeRefInput("toggle");
      return;
    }
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!isTrustedClick(event.nativeEvent) || controlsLocked) return;
      stageReferencePath();
    }
  };

  // Serialize batches so overlapping paste/drop batches validate caps
  // against the live attachment list, not a stale render snapshot.
  const enqueueStageFiles = (files: File[], forcedKind?: "text" | "image") => {
    if (files.length === 0) return;
    const run = batchQueueRef.current.then(async () => {
      setReadingAttachments((n) => n + 1);
      try {
        await stageFilesBatch(
          files,
          {
            caps,
            existing: attachmentsRef.current,
            readTextAttachment,
            readImageAttachment,
            onAdd: (item) => {
              attachmentsRef.current = [...attachmentsRef.current, item];
              onAddAttachment(item);
            },
            onNotice,
          },
          forcedKind,
        );
      } finally {
        setReadingAttachments((n) => Math.max(0, n - 1));
      }
    });
    batchQueueRef.current = run.catch(() => {});
    void run;
  };

  const handleFileChange = async (
    event: ChangeEvent<HTMLInputElement>,
    kind: "text" | "image",
  ) => {
    const input = event.target;
    const files = input.files ? Array.from(input.files) : [];
    input.value = "";
    if (!event.nativeEvent.isTrusted || files.length === 0) return;
    enqueueStageFiles(files, kind);
  };

  const canDropFiles = (caps.embeddedContext || caps.image) && !controlsLocked;

  useEffect(() => {
    if (controlsLocked) {
      dragDepthRef.current = 0;
      setIsDraggingFiles(false);
    }
  }, [controlsLocked]);

  const handleDragEnter = (event: DragEvent<HTMLFormElement>) => {
    // Ungated on canDropFiles: depth must stay balanced even if the lock
    // flips mid-drag, or the overlay would stick after dragleave.
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setIsDraggingFiles(true);
  };

  const handleDragOver = (event: DragEvent<HTMLFormElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    if (canDropFiles) event.dataTransfer.dropEffect = "copy";
  };

  const handleDragLeave = (event: DragEvent<HTMLFormElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDraggingFiles(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLFormElement>) => {
    dragDepthRef.current = 0;
    setIsDraggingFiles(false);
    if (event.dataTransfer?.types?.includes("Files")) event.preventDefault();
    if (!canDropFiles || !event.nativeEvent.isTrusted) return;
    const files = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : [];
    if (files.length === 0) return;
    event.preventDefault();
    enqueueStageFiles(files);
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!caps.image || controlsLocked || !event.nativeEvent.isTrusted) return;
    const items = event.clipboardData?.items;
    const images = extractPastedImageFiles(items);
    if (images.length === 0) return;
    // Only suppress the default paste when there is no text to insert;
    // rich copies (text + image) should still land in the textarea.
    if (!hasClipboardTextItem(items)) event.preventDefault();
    enqueueStageFiles(images, "image");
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

  const attachmentSummary = formatAttachmentSummary(attachments);
  const draftSizeHint = formatDraftSizeHint(text);
  const describedBy =
    attachments.length > 0
      ? `${promptHintId} ${attachmentsStatusId}`
      : promptHintId;

  return (
    <div className="mx-auto w-full max-w-3xl px-2 pb-2 pt-1 sm:px-4 sm:pb-4">
      <form
        aria-busy={isBusy}
        aria-label="Message composer"
        className={`rat-glass-surface relative rounded-[10px] p-2 sm:p-2.5 transition-shadow focus-within:ring-2 focus-within:ring-ring ${
          isDraggingFiles ? "ring-2 ring-primary bg-primary/5" : ""
        }`}
        onDragEnter={handleDragEnter}
        onDragLeave={handleDragLeave}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        onSubmit={handleSubmit}
      >
        {isDraggingFiles && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-[10px] border-2 border-dashed border-primary/70 bg-background/80 backdrop-blur-xs">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-primary/15 px-3 py-1 text-xs font-medium text-primary">
              <PaperclipIcon aria-hidden="true" className="size-3.5" />
              Drop text files or images to attach
            </span>
          </div>
        )}
        <span aria-live="polite" className="sr-only" role="status">
          {readingAttachments > 0 ? "Reading attachment…" : ""}
        </span>

        {attachments.length > 0 && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5 px-1">
            <div
              aria-label="Staged attachments"
              className="flex flex-wrap items-center gap-1.5"
              role="list"
            >
              {attachments.map((item, idx) => (
                <Badge
                  className="gap-1 rounded-md px-2 py-0.5 text-[11px] font-normal"
                  key={item.id}
                  role="listitem"
                  variant="secondary"
                >
                  <span className="max-w-[180px] truncate">{item.label}</span>
                  <button
                    aria-label={`Remove ${item.label}`}
                    className="ml-0.5 rounded-sm p-0.5 hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                    disabled={controlsLocked}
                    onClick={(e) => {
                      if (!isTrustedClick(e.nativeEvent) || controlsLocked) return;
                      onRemoveAttachment(idx);
                    }}
                    type="button"
                  >
                    <XIcon aria-hidden="true" className="size-3" />
                  </button>
                </Badge>
              ))}
            </div>
            <span
              aria-atomic="true"
              aria-label={attachmentSummary.ariaLabel}
              aria-live="polite"
              className="ml-auto font-mono text-[10px] text-muted-foreground"
              id={attachmentsStatusId}
              role="status"
            >
              {attachmentSummary.text}
            </span>
          </div>
        )}

        {showRefInput && caps.resourceLink && (
          <div
            aria-label="Attach resource reference"
            className="mb-2 flex items-center gap-1.5 px-1"
            id={refPanelId}
            role="group"
          >
            <Input
              aria-label="Resource path or URI"
              className="h-7 text-xs font-mono"
              disabled={controlsLocked}
              onChange={(e) => setReferenceInput(e.target.value)}
              onKeyDown={handleReferenceKeyDown}
              placeholder="Path or resource URI (e.g. src/main.ts)"
              ref={refInputRef}
              value={referenceInput}
            />
            <Button
              aria-label="Add resource reference"
              disabled={controlsLocked || !referenceInput.trim()}
              onClick={handleStageReference}
              size="sm"
              type="button"
              variant="secondary"
            >
              <PlusIcon aria-hidden="true" className="size-3.5 mr-1" />
              Add
            </Button>
          </div>
        )}

        <p className="sr-only" id={promptHintId}>
          Press Enter to send, Shift+Enter for a newline, and Up or Down arrow to browse prompt history.
        </p>

        <Textarea
          aria-busy={writing || awaitingSend || undefined}
          aria-describedby={describedBy}
          aria-keyshortcuts="Enter"
          aria-label="Prompt"
          className="min-h-[44px] max-h-40 w-full resize-none border-0 bg-transparent px-1.5 py-1 text-sm shadow-none focus-visible:ring-0"
          onChange={(e) => onTextChange(e.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={getComposerPlaceholder(state)}
          readOnly={writing || awaitingSend}
          ref={textareaRef}
          rows={2}
          value={text}
        />

        <div className="mt-1.5 flex items-center justify-between gap-2 px-1">
          <div
            aria-label={anyAttachmentCap ? "Attachments" : undefined}
            className="flex items-center gap-1"
            role={anyAttachmentCap ? "group" : undefined}
          >
            {anyAttachmentCap && (
              <>
                {caps.resourceLink && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        aria-controls={showRefInput ? refPanelId : undefined}
                        aria-expanded={showRefInput}
                        aria-label="Attach resource reference"
                        className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                        disabled={controlsLocked}
                        onClick={(e) => {
                          if (!isTrustedClick(e.nativeEvent)) return;
                          setShowRefInput((v) => !v);
                        }}
                        ref={refToggleRef}
                        size="sm"
                        type="button"
                        variant="ghost"
                      >
                        <Link2Icon aria-hidden="true" className="size-3.5 mr-1" />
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
                      aria-hidden="true"
                      className="hidden"
                      multiple
                      onChange={(e) => void handleFileChange(e, "text")}
                      ref={textFileRef}
                      tabIndex={-1}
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
                          <FileTextIcon aria-hidden="true" className="size-3.5 mr-1" />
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
                      aria-hidden="true"
                      className="hidden"
                      multiple
                      onChange={(e) => void handleFileChange(e, "image")}
                      ref={imageFileRef}
                      tabIndex={-1}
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
                          <ImageIcon aria-hidden="true" className="size-3.5 mr-1" />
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
            {draftSizeHint && !isTurnActive && (
              <span
                className="sr-only sm:not-sr-only sm:inline font-mono text-[10px] text-muted-foreground/80"
                title="Approximate prompt size"
              >
                {draftSizeHint}
              </span>
            )}
            {isTurnActive ? (
              <Button
                aria-keyshortcuts="Escape"
                aria-label={state?.turn?.stopping ? "Stopping generation" : "Stop generation"}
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
                <SquareIcon aria-hidden="true" className="size-3 mr-1 fill-current" />
                Stop
              </Button>
            ) : (
              <Button
                aria-keyshortcuts="Enter"
                aria-label="Send message"
                className="size-8 rounded-md p-0"
                disabled={!sendEnabled}
                size="icon"
                type="submit"
              >
                <ArrowUpIcon aria-hidden="true" className="size-4" />
              </Button>
            )}
          </div>
        </div>
      </form>
    </div>
  );
}
