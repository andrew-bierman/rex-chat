"""Black-box checks that a signalled owner ends its agent and keeps the chat.

Run as `owner_signals.py OWNER_BINARY`. The owner runs this same file as its
agent, `owner_signals.py --agent MODE PID_FILE`.
"""

import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

FAKE_REX = """#!/bin/sh
shift 5
printf '{"endpoint":"%s","host_id":"fixture","session_id":"session:fixture","block_id":"%s"}\\n' "$REX_SERVER" "$REX_BLOCK"
"""


def agent(mode, pid_file):
    """An agent that, like many real ones, does not exit when its input closes."""
    if mode == "stubborn":
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
    # A tool the agent is running. It inherits an ignored SIGTERM.
    tool = subprocess.Popen(["sleep", "300"], stdin=subprocess.DEVNULL)
    with open(pid_file, "a") as pids:
        pids.write(f"{os.getpid()}\n{tool.pid}\n")

    def send(message):
        print(json.dumps({"jsonrpc": "2.0", **message}), flush=True)

    running = None
    for line in sys.stdin:
        message = json.loads(line)
        method, key = message.get("method"), message.get("id")
        if mode == "silent-start":
            continue
        if method == "initialize":
            send({"id": key, "result": {
                "protocolVersion": 1,
                "agentCapabilities": {"sessionCapabilities": {"resume": {}}},
            }})
        elif method == "session/new":
            send({"id": key, "result": {"sessionId": "fixture-session"}})
        elif method == "session/resume":
            send({"id": key, "result": {}})
        elif method == "session/prompt":
            running = key
            send({"method": "session/update", "params": {
                "sessionId": "fixture-session",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": "partial answer"},
                },
            }})
            if message["params"]["prompt"][0]["text"] == "quick":
                send({"id": key, "result": {"stopReason": "end_turn"}})
        elif method == "session/cancel" and mode != "stubborn":
            send({"id": running, "result": {"stopReason": "cancelled"}})
    while True:
        time.sleep(60)


def until(check, seconds=20):
    deadline = time.monotonic() + seconds
    while True:
        value = check()
        if value:
            return value
        if time.monotonic() > deadline:
            raise AssertionError(f"timed out; last value: {value!r}")
        time.sleep(0.02)


def running(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    # An orphan can stay a zombie when nothing in a container reaps it.
    state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout
    return bool(state.strip()) and not state.strip().startswith("Z")


class Owner:
    def __init__(self, root, binary, mode):
        self.root, self.binary = root, binary
        self.directory = root / "chat"
        self.pid_file = root / "pids"
        rex = root / "rex"
        rex.write_text(FAKE_REX)
        rex.chmod(0o700)
        self.command = [sys.executable, "-I", "-S", __file__, "--agent", mode, str(self.pid_file)]

    def start(self, *command, **options):
        env = {
            "PATH": f"{self.root}:{os.environ['PATH']}", "HOME": str(self.root), "TMPDIR": str(self.root),
            "REX_SERVER": f"unix://{self.root}/rex.sock", "REX_BLOCK": "block:fixture",
        }
        self.process = subprocess.Popen(
            [self.binary, str(self.directory), *command], env=env, cwd=self.root, **options,
        )

    def create(self, **options):
        self.start("create", *self.command, **options)

    def pids(self):
        try:
            return [int(pid) for pid in self.pid_file.read_text().split()]
        except FileNotFoundError:
            return []

    def send(self, op, **fields):
        stream = socket.socket(socket.AF_UNIX)
        stream.settimeout(15)
        stream.connect(str(self.directory / "sock"))
        stream.sendall(json.dumps({"op": op, **fields}).encode())
        stream.shutdown(socket.SHUT_WR)
        return stream

    def call(self, op, **fields):
        with self.send(op, **fields) as stream:
            return receive(stream)

    def ready(self):
        assert self.process.poll() is None, "owner exited"
        try:
            return "result" in self.call("discover")
        except (OSError, ValueError):
            return False

    def begin_turn(self, text="work"):
        stream = self.send("submit", text=text)
        until(lambda: (t := self.call("events", cursor=0)["result"]["turn"]) and t["active"] and t["events"])
        return stream

    def end(self, signum, within=12):
        """Signals the owner and checks that nothing it started outlives it."""
        pids = self.pids()
        assert len(pids) >= 2 and all(map(running, pids)), pids
        self.process.send_signal(signum)
        code = self.process.wait(within)
        assert code == -signum, f"exit status hides the signal: {code}"
        left = [pid for pid in pids if running(pid)]
        # A killed process can take a moment to disappear.
        if left:
            time.sleep(0.5)
            left = [pid for pid in pids if running(pid)]
        assert not left, f"{len(left)} of {len(pids)} agent processes outlived the owner"
        assert not (self.directory / "sock").exists(), "the socket was left behind"
        self.pid_file.unlink()

    def clean_up(self):
        if self.process.poll() is None:
            self.process.kill()
            self.process.wait(10)
        for pid in self.pids():
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass


def receive(stream):
    data = b""
    while chunk := stream.recv(65536):
        data += chunk
    return json.loads(data)


def idle_agent_ends_with_its_owner(owner):
    """Each way a terminal or service manager ends the owner also ends the agent and its tools."""
    owner.create()
    for signum in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        until(owner.ready)
        owner.end(signum)
        owner.start("resume")
    until(owner.ready)


def running_turn_is_saved(owner):
    """A turn is stopped and recorded, its sender is told, and the chat resumes."""
    owner.create()
    until(owner.ready)
    with owner.begin_turn() as stream:
        owner.end(signal.SIGTERM)
        assert receive(stream) == {"error": "ACP turn cancelled"}
    owner.start("resume")
    until(owner.ready)
    turns = owner.call("replay", cursor=0)["result"]["turns"]
    assert [(t["prompt"], t["reply"]) for t in turns] == [("work", "partial answer")], turns
    assert owner.call("submit", text="quick") == {"result": {"cursor": 2}}


def stubborn_agent_cannot_hold_up_shutdown(owner):
    """An agent that ignores both the stop request and SIGTERM is killed."""
    owner.create()
    until(owner.ready)
    with owner.begin_turn():
        owner.end(signal.SIGTERM)


def starting_agent_ends_with_its_owner(owner):
    """An owner given up on while its agent starts leaves nothing, so a retry works."""
    owner.create(stderr=subprocess.DEVNULL)
    until(lambda: len(owner.pids()) == 2)
    owner.end(signal.SIGTERM)
    left = sorted(p.name for p in owner.directory.iterdir())
    assert left == ["owner.lock"], left


def ignored_hangup_stays_ignored(owner):
    """`nohup` keeps an owner running after its terminal closes."""
    owner.create(preexec_fn=lambda: signal.signal(signal.SIGHUP, signal.SIG_IGN))
    until(owner.ready)
    owner.process.send_signal(signal.SIGHUP)
    time.sleep(0.5)
    assert owner.ready()


CHECKS = [
    (idle_agent_ends_with_its_owner, "polite"),
    (running_turn_is_saved, "polite"),
    (stubborn_agent_cannot_hold_up_shutdown, "stubborn"),
    (starting_agent_ends_with_its_owner, "silent-start"),
    (ignored_hangup_stays_ignored, "polite"),
]


def main():
    failures = 0
    for check, mode in CHECKS:
        with tempfile.TemporaryDirectory(prefix="rs-") as temp:
            owner = Owner(Path(temp).resolve(), sys.argv[1], mode)
            started = time.monotonic()
            try:
                check(owner)
                print(f"ok   {check.__name__} ({time.monotonic() - started:.1f}s)")
            except (AssertionError, OSError, ValueError, KeyError, subprocess.TimeoutExpired) as error:
                failures += 1
                print(f"FAIL {check.__name__}: {type(error).__name__}: {error}")
            finally:
                owner.clean_up()
    sys.exit(1 if failures else 0)


if sys.argv[1] == "--agent":
    agent(*sys.argv[2:])
else:
    main()
