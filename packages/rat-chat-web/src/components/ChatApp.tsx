import { canAddAttachment } from "@/api/attachments";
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
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { HistoryIcon, MessageSquareIcon, SearchIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStickToBottomContext } from "use-stick-to-bottom";
import {
  emptyStateCopy,
  extractLiveTurnView,
  isSendSettled,
  reconcileChatState,
  resyncDelay,
  type ChatStateOrigin,
} from "./chat-state";
import { ChatComposer } from "./ChatComposer";
import { ChatHeader, type ConnectionState, type ThemeMode } from "./ChatHeader";
import { CommandPalette } from "./CommandPalette";
import { CompletedTurnItem, extractTurnCopyText } from "./CompletedTurnItem";
import { copyTextToClipboard } from "./CopyButton";
import { LiveTurnView } from "./LiveTurnView";
import {
  CodeBlockPrefsContext,
  DEFAULT_CODE_BLOCK_PREFS,
  type CodeBlockPrefs,
} from "./MarkdownCodeBlock";
import { PermissionOffers } from "./PermissionOffers";
import { ReconnectBanner } from "./ReconnectBanner";
import { deriveReconnectBanner } from "./reconnect-state";
import {
  createPromptHistory,
  loadStoredPromptHistory,
  mergePromptEntries,
  promptHistoryStorageKey,
  recordPromptEntry,
  resetPromptCursor,
  saveStoredPromptHistory,
  stepPromptHistory,
  type PromptHistoryState,
} from "./prompt-history";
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
import {
  formatDuration,
  formatTokenCount,
  loadStoredTurnDurations,
  saveStoredTurnDurations,
  summarizeSessionUsage,
} from "./turn-metrics";
import {
  computeTurnWindow,
  DEFAULT_TURN_WINDOW,
  expandWindowForPosition,
  nextTurnWindowSize,
  TURN_WINDOW_STEP,
} from "./turn-window";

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
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator === "undefined" ? true : navigator.onLine !== false,
  );
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [focusedTurn, setFocusedTurn] = useState<number | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);
  const [firstUnreadTurn, setFirstUnreadTurn] = useState<number | null>(null);
  const [turnWindow, setTurnWindow] = useState(DEFAULT_TURN_WINDOW);
  const [promptHistory, setPromptHistory] = useState<PromptHistoryState>(() =>
    createPromptHistory(),
  );
  const [toolControl, setToolControl] = useState<ToolBlockControl>({
    generation: 0,
    expanded: null,
  });
  const [codeBlockPrefs, setCodeBlockPrefs] = useState<CodeBlockPrefs>(
    DEFAULT_CODE_BLOCK_PREFS,
  );
  const [turnDurations, setTurnDurations] = useState<Map<number, number>>(
    () => new Map(),
  );
  const [liveTurnStartedAt, setLiveTurnStartedAt] = useState<number | null>(
    null,
  );

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const stateRef = useRef<ChatState | null>(null);
  const completedRef = useRef<CompletedTurn[]>([]);
  const sendRevisionRef = useRef<number | null>(null);
  const lastResyncAtRef = useRef<number | null>(null);
  const resyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeTurnTimingRef = useRef<{
    turnId: string | null;
    startedAt: number;
    baseCount: number;
  } | null>(null);
  const lastDurationSessionRef = useRef<string | null>(null);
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

  // Reopens the event stream, whose first frame is always complete. The
  // connection itself is healthy, so the reconnect banner stays hidden.
  const requestResync = useCallback(() => {
    if (resyncTimerRef.current !== null) return;
    resyncTimerRef.current = setTimeout(() => {
      resyncTimerRef.current = null;
      lastResyncAtRef.current = performance.now();
      setReconnectSeq((prev) => prev + 1);
    }, resyncDelay(lastResyncAtRef.current, performance.now()));
  }, []);

  const applyIncomingState = useCallback(
    (incoming: ChatState, origin: ChatStateOrigin) => {
      const update = reconcileChatState(
        stateRef.current,
        incoming,
        completedRef.current,
        origin,
      );
      if (update.kind === "gap") requestResync();
      if (update.kind !== "applied") return;

      stateRef.current = update.state;
      completedRef.current = update.completedTurns;
      setState(update.state);
      setCompletedTurns(update.completedTurns);

      settleSend();
    },
    [settleSend, requestResync],
  );

  const handleRetryConnection = useCallback(() => {
    setRetrying(true);
    setConnectionState("connecting");
    setReconnectSeq((prev) => prev + 1);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOnline = () => {
      setIsOnline(true);
      handleRetryConnection();
    };
    const onOffline = () => {
      setIsOnline(false);
      setConnectionState("reconnecting");
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [handleRetryConnection]);

  useEffect(() => {
    let active = true;
    // Whether this subscription has delivered a frame yet.
    let streamDelivered = false;

    void client
      .getState()
      .then((initial) => {
        if (active) {
          setConnectionState("live");
          setRetrying(false);
          if (!uncertainRef.current) setLocalNotice("");
          // This state was requested after every earlier stream closed, so only
          // a frame from this subscription can be newer at the same revision.
          // Until one arrives it ranks like a frame, which keeps a retry useful
          // while the stream is down.
          applyIncomingState(initial, streamDelivered ? "response" : "stream");
        }
      })
      .catch((err) => {
        if (active) {
          setConnectionState("reconnecting");
          setRetrying(false);
          setLocalNotice(
            err instanceof Error ? err.message : "Failed to load chat state.",
          );
        }
      });

    const unsubscribe = client.subscribe(
      (next) => {
        if (active) {
          streamDelivered = true;
          setConnectionState("live");
          setRetrying(false);
          if (!uncertainRef.current) setLocalNotice("");
          applyIncomingState(next, "stream");
        }
      },
      (err) => {
        if (active) {
          setConnectionState("reconnecting");
          setRetrying(false);
          setLocalNotice((prev) => prev || err.message);
        }
      },
    );

    return () => {
      active = false;
      unsubscribe();
      // The stream is about to reopen, or the chat is closing. Either way a
      // resync still waiting has nothing left to do.
      if (resyncTimerRef.current !== null) {
        clearTimeout(resyncTimerRef.current);
        resyncTimerRef.current = null;
      }
    };
  }, [client, applyIncomingState, reconnectSeq]);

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
        applyIncomingState(next, "response");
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
    if (payloadText.trim()) {
      const storageKey = promptHistoryStorageKey(stateRef.current?.session);
      setPromptHistory((prev) => {
        const next = recordPromptEntry(prev, payloadText);
        saveStoredPromptHistory(storageKey, next.entries);
        return next;
      });
    }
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

  const searchActive = searchQuery.trim().length > 0;
  const windowedSlice = useMemo(
    () => computeTurnWindow(visibleTurns, turnWindow, searchActive),
    [visibleTurns, turnWindow, searchActive],
  );

  const visibleIndices = useMemo(
    () => visibleTurns.map((item) => item.index),
    [visibleTurns],
  );

  // Seed prompt history once per session from localStorage, then append new turns.
  const storageKey = promptHistoryStorageKey(state?.session);
  const lastSeededKeyRef = useRef<string | null>(null);
  const lastSeededTurnCountRef = useRef(0);
  useEffect(() => {
    const isNewKey = lastSeededKeyRef.current !== storageKey;
    const stored = isNewKey ? loadStoredPromptHistory(storageKey) : [];
    const newTurns = isNewKey
      ? completedTurns
      : completedTurns.slice(lastSeededTurnCountRef.current);
    lastSeededKeyRef.current = storageKey;
    lastSeededTurnCountRef.current = completedTurns.length;
    const fromTurns = newTurns
      .map((turn) => extractTurnCopyText(turn, "user"))
      .filter((user): user is string => Boolean(user && user.trim()));
    if (stored.length === 0 && fromTurns.length === 0) return;
    setPromptHistory((prev) => {
      const base = isNewKey ? stored : prev.entries;
      const merged = mergePromptEntries(base, fromTurns);
      if (
        merged.length === prev.entries.length &&
        merged.every((entry, idx) => entry === prev.entries[idx])
      ) {
        return prev;
      }
      return {
        entries: merged,
        cursor:
          prev.cursor >= prev.entries.length
            ? merged.length
            : Math.min(prev.cursor, merged.length),
        draft: prev.draft,
      };
    });
  }, [storageKey, completedTurns]);

  // Automatically expand the turn window if keyboard navigation or unread jump
  // focuses a turn earlier than the current tail window.
  useEffect(() => {
    if (focusedTurn === null || searchActive) return;
    const pos = visibleIndices.indexOf(focusedTurn);
    if (pos === -1) return;
    setTurnWindow((prev) =>
      expandWindowForPosition(visibleTurns.length, prev, pos),
    );
  }, [focusedTurn, searchActive, visibleIndices, visibleTurns.length]);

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

  const toggleCodeWordWrap = useCallback(() => {
    setCodeBlockPrefs((prev) => ({
      ...prev,
      wordWrap: !prev.wordWrap,
    }));
  }, []);

  // Load persisted turn durations once per session.
  const currentSession = state?.session ?? null;
  useEffect(() => {
    if (currentSession === lastDurationSessionRef.current) return;
    lastDurationSessionRef.current = currentSession;
    setTurnDurations(loadStoredTurnDurations(currentSession));
  }, [currentSession]);

  // Track live turn start timestamp and freeze duration when the turn completes.
  const isTurnRunning = Boolean(state?.turn?.active || state?.pending !== null);
  const activeTurnId = state?.turn?.id ?? null;
  useEffect(() => {
    if (isTurnRunning) {
      const current = activeTurnTimingRef.current;
      if (!current) {
        const now = Date.now();
        activeTurnTimingRef.current = {
          turnId: activeTurnId,
          startedAt: now,
          baseCount: completedTurns.length,
        };
        setLiveTurnStartedAt(now);
      } else if (
        activeTurnId &&
        current.turnId &&
        current.turnId !== activeTurnId
      ) {
        const now = Date.now();
        activeTurnTimingRef.current = {
          turnId: activeTurnId,
          startedAt: now,
          baseCount: completedTurns.length,
        };
        setLiveTurnStartedAt(now);
      } else if (activeTurnId && !current.turnId) {
        current.turnId = activeTurnId;
      }
      return;
    }

    const tracked = activeTurnTimingRef.current;
    if (!tracked) return;
    activeTurnTimingRef.current = null;
    setLiveTurnStartedAt(null);
    if (completedTurns.length > tracked.baseCount) {
      const durationMs = Math.max(0, Date.now() - tracked.startedAt);
      const turnIdx = completedTurns.length - 1;
      setTurnDurations((prev) => {
        const next = new Map(prev);
        next.set(turnIdx, durationMs);
        saveStoredTurnDurations(stateRef.current?.session, next);
        return next;
      });
    }
  }, [isTurnRunning, activeTurnId, completedTurns.length]);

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
      } else if (event.key === "w") {
        event.preventDefault();
        toggleCodeWordWrap();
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
    toggleCodeWordWrap,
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
    if (atBottom) {
      setUnreadCount(0);
      setFirstUnreadTurn(null);
    }
  }, []);

  const handleUnreadDelta = useCallback((delta: number) => {
    setUnreadCount((prev) => prev + delta);
    setFirstUnreadTurn((prev) => {
      if (prev !== null) return prev;
      const total = completedRef.current.length;
      return total > 0 ? Math.max(0, total - delta) : null;
    });
  }, []);

  const clearFocusedTurn = useCallback(() => {
    setFocusedTurn(null);
  }, []);

  const handleJumpToUnread = useCallback(() => {
    if (firstUnreadTurn !== null) {
      const pos = visibleIndices.indexOf(firstUnreadTurn);
      if (pos !== -1) {
        setTurnWindow((prev) =>
          expandWindowForPosition(visibleTurns.length, prev, pos),
        );
      }
      setFocusedTurn(firstUnreadTurn);
      setUnreadCount(0);
      setFirstUnreadTurn(null);
      return;
    }
    setUnreadCount(0);
    setFocusedTurn(null);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "End" }));
  }, [firstUnreadTurn, visibleIndices, visibleTurns.length]);

  const handleComposerTextChange = useCallback((nextText: string) => {
    setText(nextText);
    setPromptHistory((prev) => resetPromptCursor(prev));
  }, []);

  const handleStepHistory = useCallback(
    (direction: "up" | "down"): boolean => {
      const stepped = stepPromptHistory(promptHistory, direction, text);
      if (!stepped) return false;
      setPromptHistory(stepped.state);
      setText(stepped.text);
      return true;
    },
    [promptHistory, text],
  );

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

  const sessionUsage = useMemo(
    () => summarizeSessionUsage(completedTurns, turnDurations),
    [completedTurns, turnDurations],
  );
  const sessionTokenTitle = useMemo(() => {
    if (sessionUsage.totalTokens <= 0) return "";
    const parts = [
      `prompt ${formatTokenCount(sessionUsage.promptTokens)}`,
      `output ${formatTokenCount(sessionUsage.outputTokens)}`,
    ];
    if (sessionUsage.timedTurns > 0) {
      parts.push(`timed ${formatDuration(sessionUsage.totalDurationMs)}`);
    }
    return `Estimated session usage: ${parts.join(" · ")}`;
  }, [sessionUsage]);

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
  const reconnectBanner = deriveReconnectBanner({
    connectionState,
    isOnline,
    isMock: client.isMock,
    notice: localNotice,
  });

  return (
    <TooltipProvider>
      <CodeBlockPrefsContext.Provider value={codeBlockPrefs}>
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
            onJumpToUnread={handleJumpToUnread}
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
            sessionTokens={sessionUsage.totalTokens}
            sessionTokenTitle={sessionTokenTitle}
            shortcutsOpen={shortcutsOpen}
            statusText={statusText}
            toolsExpanded={Boolean(toolControl.expanded)}
            uncertain={uncertain}
            unreadCount={unreadCount}
          />

        {reconnectBanner.visible && (
          <ReconnectBanner
            detail={reconnectBanner.detail}
            offline={reconnectBanner.offline}
            onRetry={handleRetryConnection}
            retrying={retrying}
            title={reconnectBanner.title}
          />
        )}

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

            {windowedSlice.hiddenCount > 0 && (
              <div className="rat-glass-surface flex flex-wrap items-center justify-between gap-2 rounded-[10px] border px-3 py-2 text-xs text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <HistoryIcon className="size-3.5 shrink-0" />
                  Showing latest {windowedSlice.visibleItems.length} of{" "}
                  {visibleTurns.length} turns
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    className="h-6 px-2 text-[11px]"
                    onClick={() =>
                      setTurnWindow((prev) =>
                        nextTurnWindowSize(
                          prev,
                          visibleTurns.length,
                          TURN_WINDOW_STEP,
                        ),
                      )
                    }
                    size="sm"
                    type="button"
                    variant="secondary"
                  >
                    Show +{Math.min(TURN_WINDOW_STEP, windowedSlice.hiddenCount)}{" "}
                    earlier
                  </Button>
                  <Button
                    className="h-6 px-2 text-[11px]"
                    onClick={() => setTurnWindow(visibleTurns.length)}
                    size="sm"
                    type="button"
                    variant="ghost"
                  >
                    Show all
                  </Button>
                </div>
              </div>
            )}

            {windowedSlice.visibleItems.map(({ turn, index: idx }) => (
              <CompletedTurnItem
                durationMs={turnDurations.get(idx) ?? null}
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

            {liveTurn && (
              <LiveTurnView
                liveTurn={liveTurn}
                startedAt={liveTurnStartedAt}
              />
            )}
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
          onAddAttachment={(item) =>
            setAttachments((prev) =>
              canAddAttachment(prev, item.sizeBytes).ok ? [...prev, item] : prev,
            )
          }
          onNotice={setLocalNotice}
          onRemoveAttachment={(index) =>
            setAttachments((prev) => prev.filter((_, i) => i !== index))
          }
          onSend={handleSend}
          onStepHistory={handleStepHistory}
          onStop={handleStop}
          onTextChange={handleComposerTextChange}
          state={state}
          text={text}
          uncertain={uncertain}
          writing={writing}
        />

        <CommandPalette
          canStop={Boolean(state?.turn?.active && !state.turn.stopping)}
          codeWordWrap={codeBlockPrefs.wordWrap}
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
          onToggleCodeWordWrap={toggleCodeWordWrap}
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
      </CodeBlockPrefsContext.Provider>
    </TooltipProvider>
  );
}
