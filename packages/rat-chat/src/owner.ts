import net from "node:net";
import path from "node:path";

export const STANDARD_REQUEST_LIMIT = 64 * 1024;
export const RICH_REQUEST_LIMIT = 2 * 1024 * 1024;
export const RESPONSE_LIMIT = 8 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 5_000;
/** A submit is silent until its turn ends, however long that takes. Zero means no limit. */
export const SUBMIT_TIMEOUT_MS = 0;

export interface RexLocation {
  endpoint?: string;
  host_id?: string;
  host?: string;
  session_id?: string;
  block_id?: string;
}

export interface DiscoverResult {
  protocol_version?: number;
  rex?: RexLocation;
  acp_session_id: string;
  prompt_capabilities?: Record<string, boolean>;
  [key: string]: unknown;
}

export interface ReplayTurn {
  prompt: string;
  reply: string;
  [key: string]: unknown;
}

export interface ReplayResult {
  turns: ReplayTurn[];
  cursor: number;
  more?: boolean;
}

export interface TurnEvent {
  kind: "assistant_text" | "tool_call" | "tool_call_update" | string;
  text?: string;
  tool_call_id?: string;
  title?: string | null;
  status?: string | null;
  [key: string]: unknown;
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface PermissionItem {
  permission_id: number;
  tool_call: {
    title?: string;
    [key: string]: unknown;
  };
  options: PermissionOption[];
}

export interface TurnSnapshot {
  id: string;
  active: boolean;
  stopping: boolean;
  stop_reason: string | null;
  error: string | null;
  cursor: number;
  dropped: boolean;
  events: TurnEvent[];
  permissions: PermissionItem[];
}

export interface EventsResult {
  turn: TurnSnapshot | null;
}

export interface SubmitResult {
  cursor: number;
}

export interface QueuedResult {
  queued: boolean;
}

export interface OwnerEnvelope<T = Record<string, unknown>> {
  result?: T;
  error?: string;
}

export class OwnerError extends Error {
  constructor(
    message: string,
    /** "limit" is always raised before anything is sent to the owner. */
    public readonly code?: "timeout" | "transport" | "limit" | "protocol" | "owner",
    /** Nothing is listening on the socket: the owner has exited. */
    public readonly gone = false,
  ) {
    super(message);
    this.name = "OwnerError";
  }
}

export interface OwnerClientOptions {
  timeoutMs?: number;
  submitTimeoutMs?: number;
}

export class OwnerClient {
  public readonly stateDir: string;
  public readonly socketPath: string;
  private readonly timeoutMs: number;
  private readonly submitTimeoutMs: number;

  constructor(stateDir: string, options: OwnerClientOptions = {}) {
    this.stateDir = path.resolve(stateDir);
    this.socketPath = path.join(this.stateDir, "sock");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.submitTimeoutMs = options.submitTimeoutMs ?? SUBMIT_TIMEOUT_MS;
  }

  /**
   * Send a single JSON request over the Unix domain socket, half-close the write side,
   * and read the JSON response until EOF. Never retries on failure.
   */
  public call<T = Record<string, unknown>>(
    op: string,
    fields: Record<string, unknown> = {},
    options: { rich?: boolean; timeoutMs?: number } = {},
  ): Promise<OwnerEnvelope<T>> {
    const payload = JSON.stringify({ op, ...fields });
    const limit = options.rich ? RICH_REQUEST_LIMIT : STANDARD_REQUEST_LIMIT;
    // Each UTF-16 code unit encodes to at most 3 UTF-8 bytes; only scan the
    // string for exact UTF-8 byte length when the upper bound can exceed `limit`.
    if (payload.length * 3 > limit) {
      const bytes = Buffer.byteLength(payload, "utf8");
      if (bytes > limit) {
        return Promise.reject(
          new OwnerError(`Request exceeds ${limit} byte owner limit (${bytes} bytes).`, "limit"),
        );
      }
    }

    const timeout = options.timeoutMs ?? (op === "submit" ? this.submitTimeoutMs : this.timeoutMs);

    return new Promise<OwnerEnvelope<T>>((resolve, reject) => {
      let settled = false;
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      const socket = net.createConnection({ path: this.socketPath });

      const finishError = (err: OwnerError) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(err);
      };

      if (timeout > 0) {
        socket.setTimeout(timeout);
      }

      socket.on("connect", () => {
        socket.end(payload, "utf8");
      });

      socket.on("data", (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > RESPONSE_LIMIT) {
          finishError(
            new OwnerError(`Owner response exceeds ${RESPONSE_LIMIT} byte limit.`, "protocol"),
          );
          return;
        }
        chunks.push(chunk);
      });

      socket.on("timeout", () => {
        finishError(new OwnerError(`Owner request '${op}' timed out after ${timeout}ms.`, "timeout"));
      });

      socket.on("error", (err: NodeJS.ErrnoException) => {
        const gone = err.code === "ENOENT" || err.code === "ECONNREFUSED";
        finishError(new OwnerError(`Owner socket error: ${err.message}`, "transport", gone));
      });

      socket.on("end", () => {
        if (settled) return;
        settled = true;
        try {
          const raw =
            chunks.length === 1
              ? chunks[0]!.toString("utf8")
              : chunks.length === 0
                ? ""
                : Buffer.concat(chunks, totalBytes).toString("utf8");
          const parsed = JSON.parse(raw) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            reject(new OwnerError("Invalid owner response envelope.", "protocol"));
            return;
          }
          resolve(parsed as OwnerEnvelope<T>);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          reject(new OwnerError(`Failed to parse owner JSON response: ${msg}`, "protocol"));
        }
      });
    });
  }

  private async unwrap<T>(
    op: string,
    fields: Record<string, unknown> = {},
    options: { rich?: boolean; timeoutMs?: number } = {},
  ): Promise<T> {
    const envelope = await this.call<T>(op, fields, options);
    if (typeof envelope.error === "string") {
      throw new OwnerError(envelope.error, "owner");
    }
    if (!envelope.result || typeof envelope.result !== "object") {
      throw new OwnerError(`Owner returned invalid result for '${op}'.`, "protocol");
    }
    return envelope.result;
  }

  /**
   * Discovery is read-only, so a reply lost to a busy host is retried. An owner
   * that has exited, or that does not answer in time, is reported at once.
   */
  public async discover(options: { timeoutMs?: number } = {}): Promise<DiscoverResult> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.unwrap<DiscoverResult>("discover", {}, options);
      } catch (err) {
        const retryable =
          err instanceof OwnerError && !err.gone && (err.code === "owner" || err.code === "transport");
        if (!retryable || attempt >= 3) throw err;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }

  public replay(cursor = 0, options: { timeoutMs?: number } = {}): Promise<ReplayResult> {
    return this.unwrap<ReplayResult>("replay", { cursor }, options);
  }

  public events(turnId?: string | null, cursor = 0): Promise<EventsResult> {
    const fields: Record<string, unknown> = { cursor };
    if (turnId) {
      fields.turn_id = turnId;
    }
    return this.unwrap<EventsResult>("events", fields);
  }

  public submit(
    text: string,
    attachments?: unknown[],
  ): Promise<OwnerEnvelope<SubmitResult>> {
    const fields: Record<string, unknown> = { text };
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
    if (hasAttachments) {
      fields.attachments = attachments;
    }
    return this.call<SubmitResult>("submit", fields, {
      // The owner limits the decoded text itself. JSON escaping can push valid
      // text past the standard limit, so that limit must not apply here.
      rich: true,
      timeoutMs: this.submitTimeoutMs,
    });
  }

  public selectPermission(
    turnId: string,
    permissionId: number,
    optionId: string,
  ): Promise<OwnerEnvelope<QueuedResult>> {
    return this.call<QueuedResult>("select_permission", {
      turn_id: turnId,
      permission_id: permissionId,
      option_id: optionId,
    });
  }

  public stop(turnId: string): Promise<OwnerEnvelope<QueuedResult>> {
    return this.call<QueuedResult>("stop", { turn_id: turnId });
  }
}
