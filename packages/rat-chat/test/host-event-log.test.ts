import { describe, expect, test } from "bun:test";
import { HostEventLog } from "../src/host-event-log";
import type { HostSseEvent } from "../src/service-types";

const makeEvent = (n: number): HostSseEvent => ({
  type: "session_updated",
  session: {
    id: `s-${n}`,
    name: `Session ${n}`,
    acp_session_id: `acp-${n}`,
    status: "Ready",
    blocked: false,
    pending_permissions: 0,
    last_activity_at: "2026-01-01T00:00:00Z",
    preview: "",
    active: false,
    location: { endpoint: "http://127.0.0.1:1", host_id: "h1" },
  },
});

describe("HostEventLog ring buffer", () => {
  test("preserves exact sequence ordering and eviction semantics across ring wraparound", () => {
    const log = new HostEventLog(4, "abc123");
    expect(log.head).toBe(0);
    expect(log.since(0)).toEqual([]);
    expect(log.since(1)).toBeNull();

    for (let i = 1; i <= 10; i += 1) {
      log.append(makeEvent(i));
    }

    expect(log.head).toBe(10);
    // Held range is [7, 8, 9, 10], so since(6) returns all 4 and since(5) returns null.
    expect(log.since(5)).toBeNull();
    const allHeld = log.since(6);
    expect(allHeld?.map((e) => e.seq)).toEqual([7, 8, 9, 10]);
    expect(allHeld?.[0].frame).toContain("id: abc123-7\nevent: session_updated\n");
    expect(log.since(8)?.map((e) => e.seq)).toEqual([9, 10]);
    expect(log.since(10)).toEqual([]);
    expect(log.since(11)).toBeNull();
  });

  test("notifies single and multiple subscribers safely including unsubscribe during dispatch", () => {
    const log = new HostEventLog(8, "epoch1");
    let countA = 0;
    let countB = 0;

    const unsubA = log.subscribe(() => {
      countA += 1;
    });
    log.append(makeEvent(1));
    expect(countA).toBe(1);

    const unsubB = log.subscribe(() => {
      countB += 1;
      unsubA();
    });
    log.append(makeEvent(2));
    expect(countA).toBe(2);
    expect(countB).toBe(1);

    log.append(makeEvent(3));
    expect(countA).toBe(2);
    expect(countB).toBe(2);
    unsubB();
    expect(log.listenerCount).toBe(0);
  });

  test("validates epoch in parseId", () => {
    const log = new HostEventLog(8, "deadbeef");
    expect(log.parseId("deadbeef-42")).toBe(42);
    expect(log.parseId("other-42")).toBeNull();
    expect(log.parseId("deadbeef-")).toBeNull();
  });
});
