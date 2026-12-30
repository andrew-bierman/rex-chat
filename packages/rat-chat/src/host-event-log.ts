import crypto from "node:crypto";
import type { HostSseEvent } from "./service-types";

/** Enough for a phone to sleep through a busy spell; each entry is about 1 KB. */
export const HOST_EVENT_LOG_CAPACITY = 1_024;

export interface LoggedHostEvent {
  seq: number;
  /** The complete SSE frame, encoded once however many clients read it. */
  frame: string;
}

/**
 * The recent host events, shared by every `/v1/events` stream.
 *
 * Each stream keeps only its position, so a slow client holds no queue of its
 * own and still receives every event once it reads again. The positions are
 * sent as SSE ids, which lets a client that lost its connection resume.
 */
export class HostEventLog {
  /** Ids from an earlier service process must not match positions in this one. */
  private readonly epoch: string;
  private readonly buffer: Array<LoggedHostEvent | undefined>;
  private readonly listeners = new Set<() => void>();
  private start = 0;
  private size = 0;
  private lastSeq = 0;

  constructor(
    private readonly capacity = HOST_EVENT_LOG_CAPACITY,
    epoch = crypto.randomBytes(6).toString("hex"),
  ) {
    this.epoch = epoch;
    this.buffer = capacity > 0 ? new Array<LoggedHostEvent | undefined>(capacity) : [];
  }

  get head(): number {
    return this.lastSeq;
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  append(event: HostSseEvent): void {
    this.lastSeq += 1;
    const seq = this.lastSeq;
    const entry: LoggedHostEvent = {
      seq,
      frame: `id: ${this.id(seq)}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
    };
    if (this.capacity > 0) {
      const writeIdx = (this.start + this.size) % this.capacity;
      this.buffer[writeIdx] = entry;
      if (this.size < this.capacity) {
        this.size += 1;
      } else {
        this.start = (this.start + 1) % this.capacity;
      }
    }

    if (this.listeners.size === 0) return;
    if (this.listeners.size === 1) {
      const only = this.listeners.values().next().value;
      only?.();
      return;
    }
    for (const listener of [...this.listeners]) listener();
  }

  /** The events after `seq`, or null when some of them are no longer held. */
  since(seq: number): LoggedHostEvent[] | null {
    const oldest = this.lastSeq - this.size + 1;
    if (seq > this.lastSeq || seq < oldest - 1) return null;
    const skip = seq - oldest + 1;
    const remaining = this.size - skip;
    if (remaining <= 0) return [];
    const out = new Array<LoggedHostEvent>(remaining);
    for (let i = 0; i < remaining; i += 1) {
      out[i] = this.buffer[(this.start + skip + i) % this.capacity]!;
    }
    return out;
  }

  id(seq: number): string {
    return `${this.epoch}-${seq}`;
  }

  /** The position an id names, or null when it did not come from this log. */
  parseId(id: string): number | null {
    const match = /^([0-9a-z]+)-(\d{1,15})$/.exec(id);
    return match && match[1] === this.epoch ? Number(match[2]) : null;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  clear(): void {
    this.listeners.clear();
  }
}
