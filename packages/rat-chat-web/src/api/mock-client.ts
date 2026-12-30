import type { RatChatClient } from "./client";
import type { ChatState } from "./types";

export function createMockClient(): RatChatClient {
  let state: ChatState = {
    session: "rat-demo-01",
    capabilities: {
      resourceLink: true,
      embeddedContext: true,
      image: true,
    },
    status: "Ready",
    blocked: false,
    revision: 1,
    submission: "complete",
    pending: null,
    pending_files: 0,
    turn: null,
    offers: [],
    history_from: 0,
    history: [
      {
        prompt: "Inspect `src/api/client.ts` and summarize how auth tokens work.",
        reply: "",
        content: {
          reply: [
            {
              source: "thought",
              content: {
                type: "text",
                text: "Checking how `?token=` is extracted and stripped via `history.replaceState`, then verifying `X-Rat-Token` and `X-Rat-Panel: 1` headers.",
              },
            },
            {
              source: "tool",
              tool_content: {
                type: "diff",
                path: "src/api/client.ts",
                oldText: "const token = null;",
                newText: "const token = resolveAuthToken();",
              },
            },
            {
              source: "assistant",
              content: {
                type: "text",
                text: 'The bridge client reads `?token=...` on boot, immediately strips it with `history.replaceState(null, "", "/")`, and attaches `X-Rat-Token` plus `X-Rat-Panel: 1` to every request.\n\n```ts\nconst headers = {\n  "X-Rat-Panel": "1",\n  "X-Rat-Token": token,\n};\n```\n\nProvider URIs like `rat://session/local` stay inert and copyable.',
              },
            },
          ],
        },
      },
    ],
  };

  const listeners = new Set<(next: ChatState) => void>();
  let sendTimer: ReturnType<typeof setTimeout> | null = null;
  let streamTimer: ReturnType<typeof setTimeout> | null = null;

  function clearPendingTimers() {
    if (sendTimer) {
      clearTimeout(sendTimer);
      sendTimer = null;
    }
    if (streamTimer) {
      clearTimeout(streamTimer);
      streamTimer = null;
    }
  }

  function emit() {
    const snapshot = structuredClone(state);
    for (const listener of listeners) {
      listener(snapshot);
    }
  }

  return {
    isMock: true,
    async getState() {
      return structuredClone(state);
    },
    subscribe(onState) {
      listeners.add(onState);
      return () => {
        listeners.delete(onState);
      };
    },
    async send(payload) {
      clearPendingTimers();
      state = {
        ...state,
        revision: state.revision + 1,
        pending: payload.text,
        pending_files: payload.attachments.length,
        submission: "pending",
        status: "Thinking…",
      };
      emit();

      const turnId = `turn-${state.revision}`;
      sendTimer = setTimeout(() => {
        sendTimer = null;
        state = {
          ...state,
          revision: state.revision + 1,
          pending: null,
          pending_files: 0,
          status: "Waiting for approval",
          turn: {
            id: turnId,
            cursor: 1,
            active: true,
            events: [
              {
                kind: "rich_content",
                block: {
                  source: "thought",
                  content: {
                    type: "text",
                    text: "Evaluating the user prompt and preparing a safe file inspection.",
                  },
                },
              },
              {
                kind: "tool_call",
                tool_call_id: "tc-mock-1",
                title: "Read workspace status",
                status: "approval-requested",
              },
            ],
          },
          offers: [
            [turnId, "perm-1", "allow_once", "Allow once", "Run `git status` in workspace?"],
            [turnId, "perm-1", "allow_always", "Allow always", "Run `git status` in workspace?"],
            [turnId, "perm-1", "reject_once", "Reject", "Run `git status` in workspace?"],
            [turnId, "perm-1", "reject_always", "Always reject", "Run `git status` in workspace?"],
          ],
        };
        emit();
      }, 250);

      return structuredClone(state);
    },
    async respondPermission(payload) {
      clearPendingTimers();
      const approved = payload.option_id.startsWith("allow");
      state = {
        ...state,
        revision: state.revision + 1,
        offers: [],
        status: approved ? "Running tool…" : "Permission rejected",
        turn: state.turn
          ? {
              ...state.turn,
              cursor: state.turn.cursor + 1,
              events: [
                ...(state.turn.events ?? []),
                {
                  kind: "tool_call_update",
                  tool_call_id: "tc-mock-1",
                  title: "Read workspace status",
                  status: approved ? "completed" : "denied",
                },
                {
                  kind: "assistant_text",
                  text: approved
                    ? "Tool approved and completed cleanly."
                    : "Understood — skipped running the tool.",
                },
              ],
            }
          : null,
      };
      emit();

      streamTimer = setTimeout(() => {
        streamTimer = null;
        if (!state.turn) return;
        const promptText = state.history.length ? "Follow-up request" : "Prompt";
        const replyText = approved
          ? "Tool approved and completed cleanly."
          : "Understood — skipped running the tool.";
        state = {
          ...state,
          revision: state.revision + 1,
          status: "Ready",
          submission: "complete",
          history: [
            ...state.history,
            {
              prompt: promptText,
              reply: replyText,
            },
          ],
          turn: null,
        };
        emit();
      }, 450);

      return structuredClone(state);
    },
    async stop(payload) {
      clearPendingTimers();
      state = {
        ...state,
        revision: state.revision + 1,
        status: "Stopped",
        submission: "stopped",
        pending: null,
        pending_files: 0,
        offers: [],
        turn:
          state.turn && state.turn.id === payload.turn_id
            ? { ...state.turn, active: false, stopping: true }
            : null,
      };
      emit();
      return structuredClone(state);
    },
    async focusTerminal() {},
  };
}
