import { createMockClient } from "./mock-client";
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

/** Zero-split cookie scan for `rat_token` or `rat-token`, tolerating malformed sibling cookies. */
function findAuthCookieToken(cookieSource: string): string | null {
  let start = 0;
  const len = cookieSource.length;
  while (start < len) {
    let end = cookieSource.indexOf(";", start);
    if (end === -1) end = len;
    let s = start;
    while (s < end && cookieSource.charCodeAt(s) <= 32) s += 1;
    let e = end;
    while (e > s && cookieSource.charCodeAt(e - 1) <= 32) e -= 1;
    const eq = cookieSource.indexOf("=", s);
    if (eq > s && eq < e) {
      const key = cookieSource.slice(s, eq);
      if (key === "rat_token" || key === "rat-token") {
        const value = cookieSource.slice(eq + 1, e);
        if (value) {
          // Cookies are shared by every page on this host, whatever its port, so
          // another local app can leave a value that is not valid percent-encoding.
          // That must not stop the chat from loading; try the next source instead.
          try {
            return decodeURIComponent(value);
          } catch {
            // Try subsequent cookies or fallbacks.
          }
        }
      }
    }
    start = end + 1;
  }
  return null;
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
    const cookieToken = findAuthCookieToken(cookieSource);
    if (cookieToken !== null) return cookieToken;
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
  const baseHeaders = buildHeaders(token, false);
  const jsonHeaders = buildHeaders(token, true);
  const eventsUrl = buildEventsUrl(token);

  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const defaultHeaders = init.body !== undefined ? jsonHeaders : baseHeaders;
    const headers = init.headers
      ? { ...defaultHeaders, ...(init.headers as Record<string, string>) }
      : { ...defaultHeaders };
    const response = await fetchFn(path, {
      ...init,
      credentials: "same-origin",
      redirect: "error",
      headers,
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
      const source = new EventSource(eventsUrl, { withCredentials: true });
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
        body: "{}",
      });
    },
  };
}
