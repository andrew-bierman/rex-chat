#!/usr/bin/env python3
"""Deterministic local stdio ACP v1 agent for real non-mocked E2E tests."""
import argparse
import json
import os
import queue
import sys
import threading
import time

incoming_q: queue.Queue[dict] = queue.Queue()
cancel_event = threading.Event()
permission_queues: dict[str, queue.Queue[dict]] = {}
perm_lock = threading.Lock()
audit_lock = threading.Lock()
session_id = "real-e2e-session"
active = False
audit_path = os.environ.get("RAT_ACP_AUDIT_LOG") or None


def record_audit(event: str) -> None:
    if not audit_path:
        return
    with audit_lock:
        with open(audit_path, "a", encoding="utf-8") as f:
            f.write(event + "\n")


def send(msg: dict) -> None:
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", **msg}) + "\n")
    sys.stdout.flush()


def update(session_update: str, **fields) -> None:
    send({
        "method": "session/update",
        "params": {
            "sessionId": session_id,
            "update": {"sessionUpdate": session_update, **fields},
        },
    })


def reader_loop() -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        msg = json.loads(line)
        if msg.get("method") is None and msg.get("id") is not None:
            req_id = str(msg["id"])
            with perm_lock:
                q = permission_queues.get(req_id)
            if q is not None:
                q.put(msg)
                continue
        if msg.get("method") == "session/cancel":
            record_audit("session/cancel")
            cancel_event.set()
            continue
        incoming_q.put(msg)
    incoming_q.put(None)  # EOF sentinel


def extract_text(params: dict) -> str:
    parts = []
    for block in params.get("prompt", []):
        if isinstance(block, dict) and block.get("type") == "text":
            parts.append(block.get("text", ""))
    return "\n".join(parts)


def request_permission(perm_id: str, title: str) -> dict:
    q: queue.Queue[dict] = queue.Queue()
    with perm_lock:
        permission_queues[perm_id] = q
    try:
        send({
            "id": perm_id,
            "method": "session/request_permission",
            "params": {
                "sessionId": session_id,
                "toolCall": {"toolCallId": perm_id, "title": title},
                "options": [
                    {"optionId": "allow-once", "name": "Allow once", "kind": "allow_once"},
                    {"optionId": "reject-once", "name": "Reject once", "kind": "reject_once"},
                ],
            },
        })
        while True:
            if cancel_event.is_set():
                return {"outcome": "cancelled"}
            try:
                resp = q.get(timeout=0.05)
                return resp.get("result", {}).get("outcome", {"outcome": "cancelled"})
            except queue.Empty:
                continue
    finally:
        with perm_lock:
            permission_queues.pop(perm_id, None)


def pace(text: str, seconds: float) -> None:
    """For "PACED" prompts, keep the turn running long enough to observe it."""
    if "PACED" in text:
        time.sleep(seconds)


def handle_prompt(req_id, params: dict) -> None:
    cancel_event.clear()
    text = extract_text(params)

    if "PERMISSION_APPROVE" in text:
        update("tool_call", toolCallId="tool-approve", title="Approve E2E Tool", status="pending")
        outcome = request_permission("perm-approve", "Approve E2E Tool")
        if outcome.get("outcome") == "selected" and outcome.get("optionId") == "allow-once":
            record_audit("permission:allow")
            update("tool_call_update", toolCallId="tool-approve", status="completed")
            pace(text, 0.3)
            update("agent_message_chunk", content={"type": "text", "text": "APPROVED_TOOL_OK"})
            pace(text, 1.5)
            send({"id": req_id, "result": {"stopReason": "end_turn"}})
        elif cancel_event.is_set():
            send({"id": req_id, "result": {"stopReason": "cancelled"}})
        else:
            update("tool_call_update", toolCallId="tool-approve", status="failed")
            update("agent_message_chunk", content={"type": "text", "text": "UNEXPECTED_DENY"})
            send({"id": req_id, "result": {"stopReason": "end_turn"}})
        return

    if "PERMISSION_DENY" in text:
        update("tool_call", toolCallId="tool-deny", title="Deny E2E Tool", status="pending")
        outcome = request_permission("perm-deny", "Deny E2E Tool")
        if outcome.get("outcome") == "selected" and outcome.get("optionId") == "reject-once":
            record_audit("permission:deny")
            update("tool_call_update", toolCallId="tool-deny", status="failed")
            pace(text, 0.3)
            update("agent_message_chunk", content={"type": "text", "text": "DENIED_TOOL_OK"})
            pace(text, 1.5)
            send({"id": req_id, "result": {"stopReason": "end_turn"}})
        elif cancel_event.is_set():
            send({"id": req_id, "result": {"stopReason": "cancelled"}})
        else:
            update("tool_call_update", toolCallId="tool-deny", status="completed")
            update("agent_message_chunk", content={"type": "text", "text": "UNEXPECTED_ALLOW"})
            send({"id": req_id, "result": {"stopReason": "end_turn"}})
        return

    if "RPC_ERROR" in text:
        update("agent_message_chunk", content={"type": "text", "text": "PARTIAL_REPLY"})
        send({"id": req_id, "error": {"code": -32000, "message": "model overloaded, try again"}})
        return

    if "EXIT_AFTER_REPLY" in text:
        update("agent_message_chunk", content={"type": "text", "text": "LAST_WORDS"})
        send({"id": req_id, "result": {"stopReason": "end_turn"}})
        time.sleep(0.3)
        os._exit(0)

    if "EXIT_DURING_REPLY" in text:
        update("agent_message_chunk", content={"type": "text", "text": "HALF_DONE"})
        time.sleep(0.3)
        os._exit(1)

    if "HANG" in text:
        update("agent_message_chunk", content={"type": "text", "text": "HANGING"})
        cancel_event.wait(60)
        send({"id": req_id, "result": {"stopReason": "cancelled"}})
        return

    words = text.split()
    if words and words[0] == "BIG":
        update("agent_message_chunk", content={"type": "text", "text": "x" * int(words[1])})
        send({"id": req_id, "result": {"stopReason": "end_turn"}})
        return

    if words and words[0] == "PACE":  # PACE <count> <milliseconds>
        for i in range(int(words[1])):
            update("agent_message_chunk", content={"type": "text", "text": f"C{i} "})
            if cancel_event.wait(int(words[2]) / 1000):
                send({"id": req_id, "result": {"stopReason": "cancelled"}})
                return
        send({"id": req_id, "result": {"stopReason": "end_turn"}})
        return

    if "SLOW_STREAM" in text:
        for i in range(1, 30):
            if cancel_event.is_set():
                send({"id": req_id, "result": {"stopReason": "cancelled"}})
                return
            update("agent_message_chunk", content={"type": "text", "text": f"STREAM_CHUNK_{i} "})
            time.sleep(0.12)
        send({"id": req_id, "result": {"stopReason": "end_turn"}})
        return

    update("agent_message_chunk", content={"type": "text", "text": "ECHO_START: "})
    time.sleep(0.05)
    update("agent_message_chunk", content={"type": "text", "text": text})
    send({"id": req_id, "result": {"stopReason": "end_turn"}})


def main() -> None:
    global active, audit_path
    parser = argparse.ArgumentParser()
    parser.add_argument("--audit", default=None)
    parser.add_argument("--start-delay", type=float, default=0)
    parser.add_argument("--fail-new", action="store_true")
    args, _ = parser.parse_known_args()
    if args.audit:
        audit_path = args.audit

    t = threading.Thread(target=reader_loop, daemon=True)
    t.start()

    while True:
        msg = incoming_q.get()
        if msg is None:
            break
        req_id = msg.get("id")
        method = msg.get("method")
        params = msg.get("params") or {}

        if method == "initialize":
            record_audit("initialize")
            send({
                "id": req_id,
                "result": {
                    "protocolVersion": 1,
                    "agentCapabilities": {
                        "sessionCapabilities": {"resume": {}},
                        "promptCapabilities": {"embeddedContext": True, "image": True},
                    },
                },
            })
        elif method == "session/new":
            active = True
            record_audit("session/new")
            time.sleep(args.start_delay)
            if args.fail_new:
                send({"id": req_id, "error": {"code": -32000, "message": "not logged in"}})
                continue
            send({"id": req_id, "result": {"sessionId": session_id}})
        elif method == "session/resume":
            active = True
            record_audit("session/resume")
            send({"id": req_id, "result": {"sessionId": session_id}})
        elif method == "session/prompt":
            handle_prompt(req_id, params)
        else:
            send({"id": req_id, "error": {"code": -32601, "message": f"Unsupported method: {method}"}})


if __name__ == "__main__":
    main()
