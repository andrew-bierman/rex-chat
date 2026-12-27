import type {
  ChatState,
  PermissionRequest,
  SendRequest,
  StopRequest,
} from "./types";

export class RatApiError extends Error {
  readonly status: number;
  readonly definitive: boolean;

  constructor(message: string, status: number) {
    super(message);
    this.name = "RatApiError";
    this.status = status;
    // The bridge answers 502 and 503 only when it did not act on the request.
    this.definitive = (status > 0 && status < 500) || status === 502 || status === 503;
  }
}

const SESSION_TOKEN_KEY = "rat_panel_token";

export interface AuthTokenOptions {
  search?: string;
  cookie?: string;
  metaToken?: string | null;
  sessionToken?: string | null;
  replaceState?: (url: string) => void;
}

export function resolveAuthToken(options?: AuthTokenOptions): string | null {
  const hasWindow = typeof window !== "undefined";
  const hasDocument = typeof document !== "undefined";

  const search = options?.search ?? (hasWindow ? window.location.search : "");
  if (search) {
    const params = new URLSearchParams(search);
    const urlToken = params.get("token");
    if (urlToken) {
      if (hasWindow) {
        try {
          window.sessionStorage?.setItem(SESSION_TOKEN_KEY, urlToken);
        } catch {
          // Ignore storage failures in restricted contexts
        }
      }
      if (options?.replaceState) {
        options.replaceState("/");
      } else if (hasWindow && window.history?.replaceState) {
        window.history.replaceState(null, "", "/");
      }
      return urlToken;
    }
  }

  const metaToken =
    options?.metaToken !== undefined
      ? options.metaToken
      : hasDocument
        ? document.querySelector('meta[name="rat-token"]')?.getAttribute("content") ?? null
        : null;
  if (metaToken) {
    return metaToken;
  }

  const cookieSource = options?.cookie ?? (hasDocument ? document.cookie : "");
  if (cookieSource) {
    for (const part of cookieSource.split(";")) {
      const [rawKey, ...rest] = part.trim().split("=");
      if (rawKey === "rat_token" || rawKey === "rat-token") {
        const value = rest.join("=");
        if (!value) continue;
        // Cookies are shared by every page on this host, whatever its port, so
        // another local app can leave a value that is not valid percent-encoding.
        // That must not stop the chat from loading; try the next source instead.
        try {
          return decodeURIComponent(value);
        } catch {
          continue;
        }
      }
    }
  }

  if (options?.sessionToken !== undefined) {
    return options.sessionToken || null;
  }
  if (hasWindow) {
    try {
      const stored = window.sessionStorage?.getItem(SESSION_TOKEN_KEY);
      if (stored) return stored;
    } catch {
      // Ignore storage failures in restricted contexts
    }
  }

  return null;
}

export function isMockMode(): boolean {
  if ((globalThis as { __RAT_MOCK__?: boolean }).__RAT_MOCK__ === true) {
    return true;
  }
  if (typeof window !== "undefined") {
    const params = new URLSearchParams(window.location.search);
    if (params.get("mock") === "1") return true;
  }
  return false;
}

export interface RatChatClient {
  getState(): Promise<ChatState>;
  subscribe(onState: (state: ChatState) => void, onError?: (err: Error) => void): () => void;
  send(payload: SendRequest): Promise<ChatState>;
  respondPermission(payload: PermissionRequest): Promise<ChatState>;
  stop(payload: StopRequest): Promise<ChatState>;
  focusTerminal(): Promise<void>;
  readonly isMock: boolean;
}

export function buildHeaders(token: string | null, hasJsonBody = false): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Rat-Panel": "1",
  };
  if (token) {
    headers["X-Rat-Token"] = token;
  }
  if (hasJsonBody) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

export function buildEventsUrl(token: string | null): string {
  if (!token) return "/api/events";
  const params = new URLSearchParams({ token });
  return `/api/events?${params.toString()}`;
}

export function createRatChatClient(options?: {
  token?: string | null;
  mock?: boolean;
  fetchFn?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}): RatChatClient {
  const mock = options?.mock ?? isMockMode();
  if (mock) {
    return createMockClient();
  }

  const token = options?.token !== undefined ? options.token : resolveAuthToken();
  const fetchFn = options?.fetchFn ?? fetch.bind(globalThis);

  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const hasBody = init.body !== undefined;
    const response = await fetchFn(path, {
      ...init,
      credentials: "same-origin",
      redirect: "error",
      headers: {
        ...buildHeaders(token, hasBody),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    if (!response.ok) {
      const detail = (await response.json().catch(() => ({}))) as { error?: string };
      throw new RatApiError(
        detail.error || "Chat view unavailable. Reopen the panel.",
        response.status,
      );
    }
    return (await response.json()) as T;
  }

  return {
    isMock: false,
    getState() {
      return request<ChatState>("/api/state", { method: "GET" });
    },
    subscribe(onState, onError) {
      if (typeof EventSource === "undefined") {
        return () => {};
      }
      const source = new EventSource(buildEventsUrl(token), { withCredentials: true });
      source.onmessage = (event) => {
        try {
          const parsed = JSON.parse(event.data) as ChatState;
          onState(parsed);
        } catch (err) {
          onError?.(err instanceof Error ? err : new Error("Invalid SSE payload"));
        }
      };
      source.onerror = () => {
        onError?.(new Error("Live event stream disconnected."));
      };
      return () => {
        source.close();
      };
    },
    send(payload) {
      return request<ChatState>("/api/send", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },
    respondPermission(payload) {
      return request<ChatState>("/api/permission", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },
    stop(payload) {
      return request<ChatState>("/api/stop", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },
    async focusTerminal() {
      await request<{ ok: boolean }>("/api/focus", {
        method: "POST",
        body: JSON.stringify({}),
      });
    },
  };
}

function createMockClient(): RatChatClient {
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
                text: "The bridge client reads `?token=...` on boot, immediately strips it with `history.replaceState(null, \"\", \"/\")`, and attaches `X-Rat-Token` plus `X-Rat-Panel: 1` to every request.\n\n```ts\nconst headers = {\n  \"X-Rat-Panel\": \"1\",\n  \"X-Rat-Token\": token,\n};\n```\n\nProvider URIs like `rat://session/local` stay inert and copyable.",
              },
            },
          ],
        },
      },
    ],
  };

  const listeners = new Set<(next: ChatState) => void>();
  let streamTimer: ReturnType<typeof setTimeout> | null = null;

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
      setTimeout(() => {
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
      if (streamTimer) clearTimeout(streamTimer);
      state = {
        ...state,
        revision: state.revision + 1,
        status: "Stopped",
        submission: "stopped",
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
