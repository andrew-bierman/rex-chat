"""Black-box checks of a real owner at its limits: long turns, full tables, full disks."""

import json
import os
import resource
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[4]
AGENT = REPO / "packages/rat-chat/test/fixtures/real-acp-agent.py"
FAKE_REX = """#!/bin/sh
shift 5
printf '{"endpoint":"%s","host_id":"fixture","session_id":"session:fixture","block_id":"%s"}\\n' "$REX_SERVER" "$REX_BLOCK"
"""


def until(check, seconds=20):
    deadline = time.monotonic() + seconds
    while True:
        value = check()
        if value:
            return value
        if time.monotonic() > deadline:
            raise AssertionError(f"timed out; last value: {value!r}")
        time.sleep(0.02)


class Owner:
    def __init__(self, root, binary):
        self.directory = root / "chat"
        rex = root / "rex"
        rex.write_text(FAKE_REX)
        rex.chmod(0o700)
        self.root = root
        self.binary = binary
        self.env = {
            "PATH": f"{root}:{os.environ['PATH']}", "HOME": str(root), "TMPDIR": str(root),
            "REX_SERVER": f"unix://{root}/rex.sock", "REX_BLOCK": "block:fixture",
        }
        self.start("create", sys.executable, str(AGENT))

    def start(self, *command, **env):
        # Python ignores SIGXFSZ. Passing that on makes a write past RLIMIT_FSIZE
        # fail part way with an error, the way a full disk does.
        self.process = subprocess.Popen(
            [self.binary, str(self.directory), *command],
            env={**self.env, **env}, cwd=self.root, restore_signals=False,
        )

    def connect(self):
        stream = socket.socket(socket.AF_UNIX)
        stream.settimeout(3)
        stream.connect(str(self.directory / "sock"))
        return stream

    def send(self, op, **fields):
        stream = self.connect()
        stream.sendall(json.dumps({"op": op, **fields}).encode())
        stream.shutdown(socket.SHUT_WR)
        return stream

    def call(self, op, **fields):
        with self.send(op, **fields) as stream:
            return receive(stream)

    def turn(self, cursor=0, **fields):
        return self.call("events", cursor=cursor, **fields)["result"]["turn"]

    def ready(self):
        assert self.process.poll() is None, "owner exited"
        try:
            return "result" in self.call("discover")
        except OSError:
            return False


def receive(stream):
    data = b""
    while chunk := stream.recv(65536):
        data += chunk
    return json.loads(data)


def text_of(turn):
    return "".join(e["text"] for e in turn["events"] if e["kind"] == "assistant_text")


def long_reply(owner):
    """A client that reads from the start sees the whole reply, however many chunks it took."""
    expected = "".join(f"C{i} " for i in range(400))
    assert owner.call("submit", text="PACE 400 1") == {"result": {"cursor": 1}}
    turn = owner.turn()
    assert text_of(turn) == expected, f"live text starts at {text_of(turn)[:20]!r}"
    assert turn["cursor"] == 400 and not turn["dropped"]
    # A client that fell behind must start over, and gets everything it needs to.
    behind = owner.turn(cursor=5, turn_id=turn["id"])
    assert behind["dropped"] and text_of(behind) == expected
    # One that kept up receives only what is new.
    recent = owner.turn(cursor=398, turn_id=turn["id"])
    assert not recent["dropped"] and text_of(recent) == "C398 C399 "


def history_during_a_turn(owner):
    """Earlier turns stay readable while a turn runs, and a finished turn is never missed."""
    assert "result" in owner.call("submit", text="first")
    stream = owner.send("submit", text="HANG")
    turn = until(lambda: (t := owner.turn()) and t["active"] and t["events"] and t)
    replay = owner.call("replay", cursor=0)["result"]
    assert replay["cursor"] == 1 and replay["turns"][0]["prompt"] == "first"
    owner.call("stop", turn_id=turn["id"])
    until(lambda: not owner.turn()["active"])
    replay = owner.call("replay", cursor=1)["result"]
    assert [t["prompt"] for t in replay["turns"]] == ["HANG"]
    stream.close()


def busy_owner_explains_itself(owner):
    """A refused client reads the reason instead of a connection reset."""
    idle = [owner.connect() for _ in range(16)]
    try:
        for _ in range(20):
            assert owner.call("discover") == {"error": "Too many Rat clients"}
    finally:
        for stream in idle:
            stream.close()
    until(owner.ready)
    # Refused part way through its request.
    with owner.connect() as stream:
        try:
            stream.sendall(b" " * (3 * 1024 * 1024))
            stream.shutdown(socket.SHUT_WR)
        except OSError as error:
            raise AssertionError(f"could not finish sending: {error}") from None
        assert receive(stream) == {"error": "Request exceeds 2 MiB"}


def survives_no_free_descriptors(owner):
    """Running out of descriptors delays new clients; it must not end the agent."""
    pid = owner.process.pid
    limits = resource.prlimit(pid, resource.RLIMIT_NOFILE)
    in_use = max(int(fd) for fd in os.listdir(f"/proc/{pid}/fd")) + 1
    resource.prlimit(pid, resource.RLIMIT_NOFILE, (in_use, limits[1]))
    with owner.send("discover") as stream:
        time.sleep(0.4)
        assert owner.process.poll() is None, "owner exited"
        resource.prlimit(pid, resource.RLIMIT_NOFILE, limits)
        assert "result" in receive(stream)


def full_disk_does_not_lose_the_chat(owner):
    """A prompt that could not be saved was not sent, and the chat stays usable."""
    journal = owner.directory / "journal"
    assert "result" in owner.call("submit", text="before")
    saved = journal.read_bytes()
    pid = owner.process.pid
    limits = resource.prlimit(pid, resource.RLIMIT_FSIZE)
    resource.prlimit(pid, resource.RLIMIT_FSIZE, (len(saved) + 3, limits[1]))
    refused = owner.call("submit", text="does not fit")
    resource.prlimit(pid, resource.RLIMIT_FSIZE, limits)
    assert refused == {"error": "The prompt could not be saved, so it was not sent"}, refused
    assert journal.read_bytes() == saved, "a partial record was left in the journal"
    assert owner.call("submit", text="after") == {"result": {"cursor": 2}}


def agent_exit_does_not_lose_the_chat(owner):
    """An agent that dies during a turn ends that turn, not the chat."""
    assert owner.call("submit", text="EXIT_DURING_REPLY") == {"result": {"cursor": 1}}
    turn = owner.turn()
    assert not turn["active"] and turn["error"] == "The agent stopped before finishing", turn
    assert owner.call("submit", text="still there") == {"result": {"cursor": 2}}
    died, after = owner.call("replay", cursor=0)["result"]["turns"]
    assert died["reply"].startswith("HALF_DONE\n\n[The agent stopped before"), died
    assert after["reply"].endswith("still there"), after


def silent_agent_does_not_lose_the_chat(owner):
    """An agent past its idle limit is replaced, and the next prompt gets an answer."""
    owner.process.terminate()
    owner.process.wait(10)
    owner.start("resume", RAT_TURN_IDLE_SECS="1")
    until(owner.ready)
    assert owner.call("submit", text="HANG") == {"result": {"cursor": 1}}
    assert owner.call("submit", text="still there") == {"result": {"cursor": 2}}
    silent = owner.call("replay", cursor=0)["result"]["turns"][0]
    assert silent["reply"].startswith("HANGING\n\n[The agent stopped responding"), silent


def killed_owner_can_be_resumed(owner):
    """A chat whose owner was killed during a turn resumes without sending the prompt again."""
    assert "result" in owner.call("submit", text="before")
    stream = owner.send("submit", text="HANG")
    until(lambda: (t := owner.turn()) and t["active"] and t["events"])
    owner.process.kill()
    owner.process.wait(10)
    stream.close()
    owner.start("resume")
    until(owner.ready)
    assert owner.turn() is None, "the prompt was sent again"
    before, killed = owner.call("replay", cursor=0)["result"]["turns"]
    assert before["prompt"] == "before" and killed["prompt"] == "HANG"
    assert killed["reply"].startswith("[This turn was interrupted"), killed
    assert owner.call("submit", text="after") == {"result": {"cursor": 3}}


CHECKS = [
    long_reply, history_during_a_turn, busy_owner_explains_itself,
    agent_exit_does_not_lose_the_chat, silent_agent_does_not_lose_the_chat, killed_owner_can_be_resumed,
]
if hasattr(resource, "prlimit"):  # Linux
    CHECKS += [survives_no_free_descriptors, full_disk_does_not_lose_the_chat]

failures = 0
for check in CHECKS:
    with tempfile.TemporaryDirectory(prefix="rl-") as temp:
        owner = Owner(Path(temp).resolve(), sys.argv[1])
        try:
            until(owner.ready)
            check(owner)
            print(f"ok   {check.__name__}")
        except (AssertionError, OSError, ValueError, KeyError) as error:
            failures += 1
            print(f"FAIL {check.__name__}: {type(error).__name__}: {error}")
        finally:
            owner.process.terminate()
            owner.process.wait(10)
sys.exit(1 if failures else 0)
