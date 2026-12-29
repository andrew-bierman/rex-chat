import { createRatChatClient, RatApiError } from "@/api/client";
import type {
  ChatState,
  CompletedTurn,
  DraftAttachment,
  PermissionOptionId,
} from "@/api/types";
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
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
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  MessageSquareIcon,
  MonitorIcon,
  MoonIcon,
  SearchIcon,
  SunIcon,
  TerminalIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStickToBottomContext } from "use-stick-to-bottom";
import {
  emptyStateCopy,
  extractLiveTurnView,
  isSendSettled,
  mapToolStatusToPartState,
  mergeChatState,
} from "./chat-state";
import { ChatComposer } from "./ChatComposer";
import { MarkdownMessage } from "./MarkdownMessage";
import { PermissionOffers } from "./PermissionOffers";
import { RichBlockView, ToolContentDiff } from "./RichBlockView";
import { filterCompletedTurns } from "./transcript-search";

type ConnectionState = "connecting" | "live" | "reconnecting";

function ConversationKeyboardNavigator() {
  const { scrollToBottom } = useStickToBottomContext();

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const inEditable =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        Boolean(target?.isContentEditable);
      if (inEditable) return;

      if (
        event.key === "End" ||
        ((event.metaKey || event.ctrlKey) && event.key === "ArrowDown")
      ) {
        event.preventDefault();
        void scrollToBottom();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [scrollToBottom]);

  return null;
}

type ThemeMode = "system" | "light" | "dark";

function useThemeMode() {
  const [mode, setMode] = useState<ThemeMode>(() => {
    if (typeof document !== "undefined" && document.documentElement.dataset.rexThemeActive === "1") {
      return document.documentElement.classList.contains("dark") ? "dark" : "light";
    }
    return "system";
  });

  useEffect(() => {
    const root = document.documentElement;
    const media = window.matchMedia("(prefers-color-scheme: dark)");

    const apply = () => {
      const isDark = mode === "dark" || (mode === "system" && media.matches);
      root.classList.toggle("dark", isDark);
    };

    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [mode]);

  const cycle = () => {
    setMode((prev) =>
      prev === "system" ? "light" : prev === "light" ? "dark" : "system",
    );
  };

  return { mode, cycle };
}

export function ChatApp() {
  const client = useMemo(() => createRatChatClient(), []);
  const { mode, cycle: cycleTheme } = useThemeMode();

  const [state, setState] = useState<ChatState | null>(null);
  const [completedTurns, setCompletedTurns] = useState<CompletedTurn[]>([]);
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<DraftAttachment[]>([]);
  const [writing, setWriting] = useState(false);
  const [awaitingSend, setAwaitingSend] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [localNotice, setLocalNotice] = useState("");
  const [connectionState, setConnectionState] = useState<ConnectionState>(
    client.isMock ? "live" : "connecting",
  );
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const stateRef = useRef<ChatState | null>(null);
  const completedRef = useRef<CompletedTurn[]>([]);
  // The revision at which the server accepted the send we are waiting on.
  const sendRevisionRef = useRef<number | null>(null);
  const uncertainRef = useRef(false);
  uncertainRef.current = uncertain;

  const settleSend = useCallback(() => {
    const latest = stateRef.current;
    if (sendRevisionRef.current === null || !isSendSettled(latest, sendRevisionRef.current)) return;
    sendRevisionRef.current = null;
    setAwaitingSend(false);
    if (latest?.submission === "complete" || latest?.submission === "stopped") {
      setText("");
      setAttachments([]);
    }
  }, []);

  const applyIncomingState = useCallback((incoming: ChatState) => {
    const merged = mergeChatState(
      stateRef.current,
      incoming,
      completedRef.current,
    );
    if (!merged) return;

    stateRef.current = merged.state;
    completedRef.current = merged.completedTurns;
    setState(merged.state);
    setCompletedTurns(merged.completedTurns);

    settleSend();
  }, [settleSend]);

  useEffect(() => {
    let active = true;

    void client
      .getState()
      .then((initial) => {
        if (active) {
          setConnectionState("live");
          applyIncomingState(initial);
        }
      })
      .catch((err) => {
        if (active) {
          setConnectionState("reconnecting");
          setLocalNotice(
            err instanceof Error ? err.message : "Failed to load chat state.",
          );
        }
      });

    const unsubscribe = client.subscribe(
      (next) => {
        if (active) {
          setConnectionState("live");
          // An unconfirmed action keeps its explanation while it blocks input.
          if (!uncertainRef.current) setLocalNotice("");
          applyIncomingState(next);
        }
      },
      (err) => {
        // Report a dropped stream even after the first state has loaded;
        // otherwise the header keeps showing the last status while nothing
        // is updating. The next stream message clears it. An existing notice
        // (for example an unconfirmed action) is more specific, so keep it.
        if (active) {
          setConnectionState("reconnecting");
          setLocalNotice((prev) => prev || err.message);
        }
      },
    );

    return () => {
      active = false;
      unsubscribe();
    };
  }, [client, applyIncomingState]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen(true);
        requestAnimationFrame(() => searchInputRef.current?.focus());
      } else if (event.key === "Escape" && searchOpen) {
        event.preventDefault();
        setSearchOpen(false);
        setSearchQuery("");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [searchOpen]);

  const runMutation = useCallback(
    async (
      action: (current: ChatState) => Promise<ChatState>,
      options?: { isSend?: boolean },
    ) => {
      const current = stateRef.current;
      if (!current || writing || uncertain) return;
      setWriting(true);
      setLocalNotice("");
      try {
        const next = await action(current);
        if (options?.isSend) {
          sendRevisionRef.current = next.revision;
          setAwaitingSend(true);
        }
        applyIncomingState(next);
        settleSend();
      } catch (error) {
        const isDefinitive =
          error instanceof RatApiError ? error.definitive : false;
        const nextUncertain = !isDefinitive;
        setUncertain(nextUncertain);
        setLocalNotice(
          nextUncertain
            ? "Action unconfirmed. Check the transcript before reopening to continue."
            : error instanceof Error
              ? error.message
              : "Request failed.",
        );
      } finally {
        setWriting(false);
      }
    },
    [writing, uncertain, applyIncomingState, settleSend],
  );

  const handleSend = useCallback(() => {
    const payloadText = text;
    const payloadAttachments = attachments.map((item) => item.payload);
    void runMutation(
      (current) =>
        client.send({
          text: payloadText,
          attachments: payloadAttachments,
          revision: current.revision,
        }),
      { isSend: true },
    );
  }, [text, attachments, runMutation, client]);

  const handlePermission = useCallback(
    (turnId: string, permissionId: string, optionId: PermissionOptionId) => {
      void runMutation((current) =>
        client.respondPermission({
          turn_id: turnId,
          permission_id: permissionId,
          option_id: optionId,
          revision: current.revision,
        }),
      );
    },
    [runMutation, client],
  );

  const handleStop = useCallback(() => {
    const turnId = stateRef.current?.turn?.id;
    if (!turnId) return;
    void runMutation((current) =>
      client.stop({
        turn_id: turnId,
        revision: current.revision,
      }),
    );
  }, [runMutation, client]);

  const handleFocusTerminal = useCallback(async () => {
    setLocalNotice("");
    try {
      await client.focusTerminal();
    } catch (error) {
      setLocalNotice(
        error instanceof Error ? error.message : "Failed to focus original terminal.",
      );
    }
  }, [client]);

  const liveTurn = useMemo(
    () => (state?.turn?.active ? extractLiveTurnView(state.turn) : null),
    [state?.turn],
  );

  const visibleTurns = useMemo(
    () => filterCompletedTurns(completedTurns, searchQuery),
    [completedTurns, searchQuery],
  );

  const emptyCopy = emptyStateCopy(state !== null, localNotice);
  const statusText = uncertain
    ? localNotice
    : localNotice || state?.status || "Connecting…";
  const isLive = Boolean(state?.turn?.active || awaitingSend);
  const connectionTitle =
    connectionState === "live"
      ? "Live stream connected"
      : connectionState === "connecting"
        ? "Connecting to live stream…"
        : "Reconnecting to live stream…";

  return (
    <TooltipProvider>
      <div className="flex h-dvh flex-col overflow-x-hidden bg-background text-foreground">
        {/* Compact macOS Liquid Glass Title / Status Header */}
        <header className="rat-glass-surface sticky top-0 z-20 flex h-11 shrink-0 items-center justify-between border-x-0 border-t-0 px-2.5 sm:px-3.5">
          <div className="flex items-center gap-2 min-w-0">
            <span
              aria-label={connectionTitle}
              className={`inline-block size-2 rounded-full shrink-0 ${
                connectionState === "live"
                  ? "bg-emerald-500"
                  : "bg-amber-500 animate-pulse"
              }`}
              title={connectionTitle}
            />
            <h1 className="truncate text-xs font-semibold tracking-tight">
              Rex Chat
            </h1>
            {state?.session && (
              <Badge
                className="hidden sm:inline-flex rounded-md px-1.5 py-0 font-mono text-[10px] font-normal"
                variant="secondary"
              >
                {state.session}
              </Badge>
            )}
            {client.isMock && (
              <Badge
                className="rounded-md px-1.5 py-0 text-[10px]"
                variant="outline"
              >
                Mock
              </Badge>
            )}
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2">
            <Badge
              aria-live="polite"
              className="max-w-[130px] sm:max-w-[240px] truncate rounded-full px-2 sm:px-2.5 py-0.5 text-[11px] font-normal"
              role="status"
              title={statusText}
              variant={uncertain ? "destructive" : "secondary"}
            >
              {isLive ? <Shimmer duration={1.4}>{statusText}</Shimmer> : statusText}
            </Badge>
            <Button
              aria-label="Search transcript (Ctrl/Cmd+K)"
              aria-pressed={searchOpen}
              className="size-8 sm:size-7 rounded-md"
              onClick={() => {
                setSearchOpen((prev) => {
                  const next = !prev;
                  if (next) {
                    requestAnimationFrame(() => searchInputRef.current?.focus());
                  } else {
                    setSearchQuery("");
                  }
                  return next;
                });
              }}
              size="icon"
              title="Search transcript (⌘K / Ctrl+K)"
              type="button"
              variant={searchOpen ? "secondary" : "ghost"}
            >
              <SearchIcon className="size-3.5" />
            </Button>
            <Button
              aria-label="Focus original terminal"
              className="size-8 sm:size-7 rounded-md"
              onClick={() => void handleFocusTerminal()}
              size="icon"
              title="Focus original terminal"
              type="button"
              variant="ghost"
            >
              <TerminalIcon className="size-3.5" />
            </Button>
            <Button
              aria-label={`Theme: ${mode}`}
              className="size-8 sm:size-7 rounded-md"
              onClick={cycleTheme}
              size="icon"
              title={`Theme: ${mode} (click to switch)`}
              type="button"
              variant="ghost"
            >
              {mode === "dark" ? (
                <MoonIcon className="size-3.5" />
              ) : mode === "light" ? (
                <SunIcon className="size-3.5" />
              ) : (
                <MonitorIcon className="size-3.5" />
              )}
            </Button>
          </div>
        </header>

        {searchOpen && (
          <div className="rat-glass-surface z-10 border-x-0 border-t-0 px-2.5 py-1.5 sm:px-3.5">
            <div className="mx-auto flex w-full max-w-3xl items-center gap-2">
              <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <Input
                aria-label="Filter transcript turns"
                className="h-7 flex-1 border-0 bg-transparent px-1 text-xs shadow-none focus-visible:ring-0"
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter turns by prompt, reply, file, or diff…"
                ref={searchInputRef}
                value={searchQuery}
              />
              {searchQuery.trim() && (
                <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                  {visibleTurns.length}/{completedTurns.length}
                </span>
              )}
              <Button
                aria-label="Close transcript search"
                className="size-6 rounded-md"
                onClick={() => {
                  setSearchOpen(false);
                  setSearchQuery("");
                }}
                size="icon"
                type="button"
                variant="ghost"
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
          </div>
        )}

        {/* Scrollable Transcript */}
        <Conversation className="flex-1 min-h-0">
          <ConversationKeyboardNavigator />
          <ConversationContent className="mx-auto w-full max-w-3xl gap-3 px-2 py-3 sm:gap-5 sm:px-4 sm:py-5">
            {completedTurns.length === 0 &&
              !state?.pending &&
              !liveTurn && (
                <ConversationEmptyState
                  description={emptyCopy.description}
                  icon={<MessageSquareIcon className="size-7 opacity-60" />}
                  title={emptyCopy.title}
                />
              )}

            {searchQuery.trim() &&
              completedTurns.length > 0 &&
              visibleTurns.length === 0 && (
                <ConversationEmptyState
                  description={`No turns matched "${searchQuery.trim()}".`}
                  icon={<SearchIcon className="size-6 opacity-60" />}
                  title="No matching turns"
                />
              )}

            {visibleTurns.map(({ turn, index: idx }) => (
              <div className="flex flex-col gap-3 sm:gap-4" key={`turn-${idx}`}>
                {(turn.prompt || (turn.content?.prompt?.length ?? 0) > 0) && (
                  <Message from="user">
                    <MessageContent className="rat-glass-surface rounded-[10px] px-2.5 py-2 sm:px-3.5 sm:py-2.5 break-words [overflow-wrap:anywhere]">
                      {turn.prompt && (
                        <p className="whitespace-pre-wrap text-sm">{turn.prompt}</p>
                      )}
                      {turn.content?.prompt?.map((entry, entryIdx) => (
                        <RichBlockView
                          entry={{ source: "user", content: entry.content, tool_content: entry.tool_content, notice: entry.notice }}
                          key={`p-${idx}-${entryIdx}`}
                        />
                      ))}
                    </MessageContent>
                  </Message>
                )}

                {(turn.reply || (turn.content?.reply?.length ?? 0) > 0) && (
                  <Message from="assistant">
                    <MessageContent className="w-full min-w-0 space-y-2.5 break-words [overflow-wrap:anywhere]">
                      {turn.content?.reply?.length ? (
                        turn.content.reply.map((entry, entryIdx) => (
                          <RichBlockView
                            entry={entry}
                            key={`r-${idx}-${entryIdx}`}
                          />
                        ))
                      ) : (
                        <MarkdownMessage text={turn.reply} />
                      )}
                    </MessageContent>
                  </Message>
                )}
              </div>
            ))}

            {state?.pending !== null && state?.pending !== undefined && (
              <Message from="user">
                <MessageContent className="rat-glass-surface rounded-[10px] px-2.5 py-2 sm:px-3.5 sm:py-2.5 break-words [overflow-wrap:anywhere]">
                  <p className="whitespace-pre-wrap text-sm">{state.pending}</p>
                  {state.pending_files > 0 && (
                    <Badge className="w-fit text-[10px]" variant="secondary">
                      {state.pending_files} attachment(s)
                    </Badge>
                  )}
                </MessageContent>
              </Message>
            )}

            {liveTurn && (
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
                    <Tool
                      className="rat-glass-surface rounded-lg overflow-hidden"
                      key={tool.tool_call_id}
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
            )}
          </ConversationContent>
          <ConversationScrollButton className="rat-glass-surface" />
        </Conversation>

        {/* Permission Confirmation Cards */}
        <PermissionOffers
          disabled={writing || uncertain}
          offers={state?.offers ?? []}
          onRespond={handlePermission}
        />

        {/* Composer */}
        <ChatComposer
          attachments={attachments}
          awaitingSend={awaitingSend}
          onAddAttachment={(item) => setAttachments((prev) => [...prev, item])}
          onNotice={setLocalNotice}
          onRemoveAttachment={(index) =>
            setAttachments((prev) => prev.filter((_, i) => i !== index))
          }
          onSend={handleSend}
          onStop={handleStop}
          onTextChange={setText}
          state={state}
          text={text}
          uncertain={uncertain}
          writing={writing}
        />
      </div>
    </TooltipProvider>
  );
}
