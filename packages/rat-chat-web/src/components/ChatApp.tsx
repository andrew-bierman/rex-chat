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
import { Badge } from "@/components/ui/badge";
import { TooltipProvider } from "@/components/ui/tooltip";
import { MessageSquareIcon, SearchIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStickToBottomContext } from "use-stick-to-bottom";
import {
  emptyStateCopy,
  extractLiveTurnView,
  isSendSettled,
  mergeChatState,
} from "./chat-state";
import { ChatComposer } from "./ChatComposer";
import { ChatHeader, type ConnectionState, type ThemeMode } from "./ChatHeader";
import { CommandPalette } from "./CommandPalette";
import { CompletedTurnItem, extractTurnCopyText } from "./CompletedTurnItem";
import { copyTextToClipboard } from "./CopyButton";
import { LiveTurnView } from "./LiveTurnView";
import { PermissionOffers } from "./PermissionOffers";
import { ShortcutsDialog } from "./ShortcutsDialog";
import {
  findNextTurnWithTools,
  ToolBlockControlContext,
  type ToolBlockControl,
} from "./tool-block-state";
import {
  downloadMarkdownFile,
  formatTranscriptMarkdown,
  sanitizeExportFilename,
} from "./transcript-export";
import { filterCompletedTurns } from "./transcript-search";
import { TranscriptSearchBar } from "./TranscriptSearchBar";
import { isEditableTarget, stepFocusedTurn } from "./turn-navigation";

interface ConversationEffectsProps {
  turnCount: number;
  liveCursor: number | null;
  focusedTurn: number | null;
  onAtBottomChange: (atBottom: boolean) => void;
  onUnreadDelta: (delta: number) => void;
  onClearFocus: () => void;
}

function ConversationEffects({
  turnCount,
  liveCursor,
  focusedTurn,
  onAtBottomChange,
  onUnreadDelta,
  onClearFocus,
}: ConversationEffectsProps) {
  const { isAtBottom, scrollToBottom } = useStickToBottomContext();
  const prevTurnCountRef = useRef(turnCount);
  const prevCursorRef = useRef(liveCursor);
  const isAtBottomRef = useRef(isAtBottom);
  isAtBottomRef.current = isAtBottom;

  useEffect(() => {
    onAtBottomChange(isAtBottom);
    if (isAtBottom) {
      onClearFocus();
    }
  }, [isAtBottom, onAtBottomChange, onClearFocus]);

  useEffect(() => {
    const turnDelta = Math.max(0, turnCount - prevTurnCountRef.current);
    const cursorAdvanced =
      liveCursor !== null && liveCursor !== prevCursorRef.current;
    prevTurnCountRef.current = turnCount;
    prevCursorRef.current = liveCursor;

    if (!isAtBottomRef.current) {
      if (turnDelta > 0) {
        onUnreadDelta(turnDelta);
      } else if (cursorAdvanced) {
        onUnreadDelta(1);
      }
    }
  }, [turnCount, liveCursor, onUnreadDelta]);

  useEffect(() => {
    if (focusedTurn === null) return;
    const el = document.querySelector<HTMLElement>(
      `[data-turn-index="${focusedTurn}"]`,
    );
    el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [focusedTurn]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isEditableTarget(event.target)) return;

      if (
        event.key === "End" ||
        ((event.metaKey || event.ctrlKey) && event.key === "ArrowDown")
      ) {
        event.preventDefault();
        onClearFocus();
        void scrollToBottom();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [scrollToBottom, onClearFocus]);

  return null;
}

function useThemeMode() {
  const [mode, setMode] = useState<ThemeMode>(() => {
    if (
      typeof document !== "undefined" &&
      document.documentElement.dataset.rexThemeActive === "1"
    ) {
      return document.documentElement.classList.contains("dark")
        ? "dark"
        : "light";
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
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [focusedTurn, setFocusedTurn] = useState<number | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);
  const [toolControl, setToolControl] = useState<ToolBlockControl>({
    generation: 0,
    expanded: null,
  });

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const stateRef = useRef<ChatState | null>(null);
  const completedRef = useRef<CompletedTurn[]>([]);
  const sendRevisionRef = useRef<number | null>(null);
  const uncertainRef = useRef(false);
  uncertainRef.current = uncertain;

  const settleSend = useCallback(() => {
    const latest = stateRef.current;
    if (
      sendRevisionRef.current === null ||
      !isSendSettled(latest, sendRevisionRef.current)
    ) {
      return;
    }
    sendRevisionRef.current = null;
    setAwaitingSend(false);
    if (latest?.submission === "complete" || latest?.submission === "stopped") {
      setText("");
      setAttachments([]);
    }
  }, []);

  const applyIncomingState = useCallback(
    (incoming: ChatState) => {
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
    },
    [settleSend],
  );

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
          if (!uncertainRef.current) setLocalNotice("");
          applyIncomingState(next);
        }
      },
      (err) => {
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
        error instanceof Error
          ? error.message
          : "Failed to focus original terminal.",
      );
    }
  }, [client]);

  const visibleTurns = useMemo(
    () => filterCompletedTurns(completedTurns, searchQuery),
    [completedTurns, searchQuery],
  );

  const visibleIndices = useMemo(
    () => visibleTurns.map((item) => item.index),
    [visibleTurns],
  );

  const stepTurn = useCallback(
    (direction: "prev" | "next") => {
      setFocusedTurn((prev) => stepFocusedTurn(prev, direction, visibleIndices));
    },
    [visibleIndices],
  );

  const stepToolTurn = useCallback(
    (direction: "prev" | "next") => {
      setFocusedTurn((prev) => findNextTurnWithTools(visibleTurns, prev, direction));
    },
    [visibleTurns],
  );

  const toggleAllToolBlocks = useCallback(() => {
    setToolControl((prev) => ({
      generation: prev.generation + 1,
      expanded: !(prev.expanded ?? false),
    }));
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const inEditable = isEditableTarget(event.target);

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen(false);
        setSearchOpen(true);
        requestAnimationFrame(() => searchInputRef.current?.focus());
        return;
      }

      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === "p"
      ) {
        event.preventDefault();
        setShortcutsOpen(false);
        setPaletteOpen((prev) => !prev);
        return;
      }

      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === "c"
      ) {
        const turns = completedRef.current;
        for (let i = turns.length - 1; i >= 0; i -= 1) {
          const replyText = extractTurnCopyText(turns[i], "assistant");
          if (replyText) {
            event.preventDefault();
            void copyTextToClipboard(replyText);
            break;
          }
        }
        return;
      }

      if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        event.preventDefault();
        stepTurn(event.key === "ArrowUp" ? "prev" : "next");
        return;
      }

      if (event.key === "Escape") {
        if (shortcutsOpen) {
          event.preventDefault();
          setShortcutsOpen(false);
        } else if (searchOpen) {
          event.preventDefault();
          setSearchOpen(false);
          setSearchQuery("");
        } else if (focusedTurn !== null) {
          event.preventDefault();
          setFocusedTurn(null);
        } else if (
          stateRef.current?.turn?.active &&
          !stateRef.current.turn.stopping &&
          !writing &&
          !uncertainRef.current
        ) {
          event.preventDefault();
          handleStop();
        }
        return;
      }

      if (inEditable) return;

      if (event.key === "j") {
        event.preventDefault();
        stepTurn("next");
      } else if (event.key === "k") {
        event.preventDefault();
        stepTurn("prev");
      } else if (event.key === "t") {
        event.preventDefault();
        stepToolTurn("next");
      } else if (event.key === "T") {
        event.preventDefault();
        stepToolTurn("prev");
      } else if (event.key === "e") {
        event.preventDefault();
        toggleAllToolBlocks();
      } else if (event.key === "?") {
        event.preventDefault();
        setShortcutsOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    searchOpen,
    shortcutsOpen,
    focusedTurn,
    writing,
    handleStop,
    stepTurn,
    stepToolTurn,
    toggleAllToolBlocks,
  ]);

  const liveTurn = useMemo(
    () => (state?.turn?.active ? extractLiveTurnView(state.turn) : null),
    [state?.turn],
  );

  const activeMatchPosition = useMemo(() => {
    if (focusedTurn === null) return null;
    const pos = visibleIndices.indexOf(focusedTurn);
    return pos === -1 ? null : pos;
  }, [focusedTurn, visibleIndices]);

  const handleAtBottomChange = useCallback((atBottom: boolean) => {
    if (atBottom) setUnreadCount(0);
  }, []);

  const handleUnreadDelta = useCallback((delta: number) => {
    setUnreadCount((prev) => prev + delta);
  }, []);

  const clearFocusedTurn = useCallback(() => {
    setFocusedTurn(null);
  }, []);

  const handleExportMarkdown = useCallback(() => {
    const turns = completedRef.current;
    if (turns.length === 0) return;
    const md = formatTranscriptMarkdown(turns, {
      session: stateRef.current?.session,
    });
    downloadMarkdownFile(
      sanitizeExportFilename(stateRef.current?.session),
      md,
    );
  }, []);

  const handleCopyTranscript = useCallback(() => {
    const turns = completedRef.current;
    if (turns.length === 0) return;
    const md = formatTranscriptMarkdown(turns, {
      session: stateRef.current?.session,
    });
    void copyTextToClipboard(md);
  }, []);

  const handleCopyLatestReply = useCallback(() => {
    const turns = completedRef.current;
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const replyText = extractTurnCopyText(turns[i], "assistant");
      if (replyText) {
        void copyTextToClipboard(replyText);
        break;
      }
    }
  }, []);

  const handleJumpToBottom = useCallback(() => {
    setFocusedTurn(null);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "End" }));
  }, []);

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
      <ToolBlockControlContext.Provider value={toolControl}>
        <div className="flex h-dvh flex-col overflow-x-hidden bg-background text-foreground">
          <ChatHeader
            connectionState={connectionState}
            connectionTitle={connectionTitle}
            hasTurns={completedTurns.length > 0}
            isLive={isLive}
            isMock={client.isMock}
            mode={mode}
            onCycleTheme={cycleTheme}
            onExportMarkdown={handleExportMarkdown}
            onFocusTerminal={() => void handleFocusTerminal()}
            onTogglePalette={() => setPaletteOpen((prev) => !prev)}
            onToggleSearch={() => {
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
            onToggleShortcuts={() => setShortcutsOpen((prev) => !prev)}
            onToggleToolsExpanded={toggleAllToolBlocks}
            paletteOpen={paletteOpen}
            searchOpen={searchOpen}
            session={state?.session}
            shortcutsOpen={shortcutsOpen}
            statusText={statusText}
            toolsExpanded={Boolean(toolControl.expanded)}
            uncertain={uncertain}
            unreadCount={unreadCount}
          />

        {searchOpen && (
          <TranscriptSearchBar
            activeMatchPosition={activeMatchPosition}
            inputRef={searchInputRef}
            matchCount={visibleTurns.length}
            onClose={() => {
              setSearchOpen(false);
              setSearchQuery("");
            }}
            onQueryChange={setSearchQuery}
            onStepMatch={stepTurn}
            query={searchQuery}
            totalCount={completedTurns.length}
          />
        )}

        <Conversation className="flex-1 min-h-0">
          <ConversationEffects
            focusedTurn={focusedTurn}
            liveCursor={state?.turn?.active ? state.turn.cursor : null}
            onAtBottomChange={handleAtBottomChange}
            onClearFocus={clearFocusedTurn}
            onUnreadDelta={handleUnreadDelta}
            turnCount={completedTurns.length}
          />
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
              <CompletedTurnItem
                index={idx}
                isFocused={focusedTurn === idx}
                key={`turn-${idx}`}
                turn={turn}
              />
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

            {liveTurn && <LiveTurnView liveTurn={liveTurn} />}
          </ConversationContent>
          <ConversationScrollButton className="rat-glass-surface" />
        </Conversation>

        <PermissionOffers
          disabled={writing || uncertain}
          offers={state?.offers ?? []}
          onRespond={handlePermission}
        />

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

        <CommandPalette
          canStop={Boolean(state?.turn?.active && !state.turn.stopping)}
          hasTurns={completedTurns.length > 0}
          onClose={() => setPaletteOpen(false)}
          onCopyLatestReply={handleCopyLatestReply}
          onCopyTranscript={handleCopyTranscript}
          onCycleTheme={cycleTheme}
          onExportMarkdown={handleExportMarkdown}
          onFocusTerminal={() => void handleFocusTerminal()}
          onJumpToBottom={handleJumpToBottom}
          onNextToolTurn={() => stepToolTurn("next")}
          onOpenSearch={() => {
            setSearchOpen(true);
            requestAnimationFrame(() => searchInputRef.current?.focus());
          }}
          onStopTurn={handleStop}
          onToggleShortcuts={() => setShortcutsOpen((prev) => !prev)}
          onToggleToolsExpanded={toggleAllToolBlocks}
          open={paletteOpen}
          themeLabel={mode}
          toolsExpanded={Boolean(toolControl.expanded)}
        />

        <ShortcutsDialog
          onClose={() => setShortcutsOpen(false)}
          open={shortcutsOpen}
        />
        </div>
      </ToolBlockControlContext.Provider>
    </TooltipProvider>
  );
}
