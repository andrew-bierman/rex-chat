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
  private readonly entries: LoggedHostEvent[] = [];
  private readonly listeners = new Set<() => void>();
  private lastSeq = 0;

  constructor(
    private readonly capacity = HOST_EVENT_LOG_CAPACITY,
    epoch = crypto.randomBytes(6).toString("hex"),
  ) {
    this.epoch = epoch;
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
    this.entries.push({
      seq,
      frame: `id: ${this.id(seq)}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
    });
    if (this.entries.length > this.capacity) this.entries.shift();
    for (const listener of [...this.listeners]) listener();
  }

  /** The events after `seq`, or null when some of them are no longer held. */
  since(seq: number): LoggedHostEvent[] | null {
    const oldest = this.lastSeq - this.entries.length + 1;
    if (seq > this.lastSeq || seq < oldest - 1) return null;
    return this.entries.slice(seq - oldest + 1);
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
