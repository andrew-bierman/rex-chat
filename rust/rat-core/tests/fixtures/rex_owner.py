"""Bounded owner test. RAT_TEST_REAL_REX=1 uses a disposable native Rex server."""
import base64
import json
import os
import pty
import select
import termios
from pathlib import Path
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import time


def run(command, *, ok=True, timeout=15, **kwargs):
    result = subprocess.run(command, capture_output=True, text=True, timeout=timeout, **kwargs)
    assert (result.returncode == 0) == ok, (command, result.stdout, result.stderr)
    return result.stdout if ok else result.stderr


def until(check):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.05)
    raise AssertionError("Timed out waiting for the fixture")


def stop(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)


def terminal_chat(chat, directory, env, prompt, key, *, prior=b"", reply=None, cancelled=None, viewer_block="block:viewer"):
    master, slave = pty.openpty()
    process = None
    try:
        termios.tcsetwinsize(slave, (30, 120))
        process = subprocess.Popen(
            [sys.executable, str(chat / "rex_chat.py"), "open", str(directory)],
            stdin=slave, stdout=slave, stderr=slave,
            env=dict(env, REX_BLOCK=viewer_block, TERM="xterm-256color", LANG="en_US.UTF-8"),
        )

        def expect(*texts):
            output = bytearray()
            deadline = time.monotonic() + 15
            while not all(text in output for text in texts):
                if process.poll() is not None or time.monotonic() > deadline:
                    raise AssertionError((texts, output[-1200:]))
                if select.select([master], [], [], 0.2)[0]:
                    output.extend(os.read(master, 4096))

        expect(b"F7 Send", prior)
        os.write(master, prompt.encode() + b"\x1b[18~")  # F7
        expect(b"F2 Reject")
        os.write(master, key)
        if cancelled is not None:
            # Curses can repaint only the suffix of “Stopped” over “Stop requested”.
            until(cancelled)
        else:
            expect(reply)
        os.write(master, b"\x1b[21~")  # F10
        # macOS drains the slave before restoring terminal attributes on exit.
        deadline = time.monotonic() + 10
        while process.poll() is None:
            if time.monotonic() >= deadline:
                raise AssertionError("Chat did not close after F10")
            if select.select([master], [], [], 0.1)[0]:
                os.read(master, 4096)
        assert process.returncode == 0
    finally:
        if process is not None:
            stop(process)
        os.close(master)
        os.close(slave)


def exercise(root, binary, real, mode):
    directory = root / "chat"
    audit = root / "audit"
    env = {
        "PATH": os.environ["PATH"], "HOME": str(root), "TMPDIR": str(root),
        "LANG": "en_US.UTF-8", "PYTHONDONTWRITEBYTECODE": "1",
    }
    capture = os.environ.get("RAT_TEST_CAPTURE_SWIFT")
    canary = None
    endpoint = f"unix://{root}/rex.sock"
    env.update(REX_SERVER=endpoint, REX_BLOCK="block:fixture")
    launch = [
        binary, str(directory), "create", sys.executable, "-I", "-S",
        str(Path(__file__).with_name("acp_agent.py")), str(audit), mode, str(root),
    ]
    if mode == "chat":
        chat = Path(__file__).resolve().parents[4] / "experiments" / "kittybrowser"
        launch[-4:] = [str(chat / "rex_chat_agent.py"), str(audit), "saved-acp-session"]
    resume = [binary, str(directory), "resume"]
    elsewhere = root / "elsewhere"
    elsewhere.mkdir()
    reopen = (
        f"session/load:saved-acp-session:{root}"
        if mode == "lifecycle-load" else "session/resume:saved-acp-session"
    )

    def connect(operation, **fields):
        payload = json.dumps({"op": operation, **fields})
        stream = socket.socket(socket.AF_UNIX)
        try:
            stream.settimeout(12)
            stream.connect(str(directory / "sock"))
            stream.sendall(payload.encode())
            stream.shutdown(socket.SHUT_WR)
            return stream
        except BaseException:
            stream.close()
            raise

    def receive(stream):
        with stream.makefile() as reply:
            return json.load(reply)

    def client(operation, *, error=None, **fields):
        with connect(operation, **fields) as stream:
            result = receive(stream)
        if error is not None:
            assert result == {"error": error}, result
            return
        return result["result"]

    def pending_turn():
        turn = client("events", cursor=0)["turn"]
        return turn if turn and turn["permissions"] else None

    def discover():
        try:
            return client("discover")
        except (OSError, ValueError):
            return None

    server = None
    owner = None
    session = "session:fixture"
    try:
        if real and capture and mode == "rich-both":
            canary = socket.socket()
            canary.bind(("127.0.0.1", 0))
            canary.listen()
            env["RAT_FIXTURE_CANARY"] = f"http://127.0.0.1:{canary.getsockname()[1]}"
        if real:
            rex = shutil.which("rex")
            assert rex, "Installed rex is required for RAT_TEST_REAL_REX=1"
            config = root / "init.lua"
            config.touch()
            with (root / "rex.log").open("w") as logs:
                server = subprocess.Popen([
                    rex, "server", "run", "--listen", endpoint, "--state-dir", str(root / "rex"),
                    "--restore=false", "--config", str(config), "--no-fs",
                ], env=env, stdout=logs, stderr=subprocess.STDOUT)
            until(lambda: (root / "rex.sock").exists())
            rex = [rex, "--autostart=false", "--timeout", "3s", "-S", endpoint]
            created = json.loads(run(rex + [
                "new", "Rat isolated fixture", "--json", "--shell=none", "--", "/bin/sleep", "60",
            ], env=env))
            session = created["session_id"]
            # Keep the original block alive across worker restart.
            script = root / "owner.sh"
            script.write_text(
                "trap 'kill \"$worker\" 2>/dev/null; exit' TERM HUP INT\n"
                + shlex.join(launch) + " &\nworker=$!\n"
                + "while [ ! -f restart ]; do sleep 0.05; done\n"
                + "kill \"$worker\"; wait \"$worker\"\n"
                + "cd elsewhere || exit 1\n"
                + "exec " + shlex.join(resume) + "\n"
            )
            created = json.loads(run(rex + [
                "run", "-s", session, "-c", str(root), "--json", "--focus=false",
                "--shell=none", "--", "/bin/sh", str(script),
            ], env=env))
            block = created["block_ids"][0]
        else:
            block = "block:fixture"
            fake = root / "rex"
            fake.write_text(
                "#!/bin/sh\n"
                'test "$1 $2 $3 $4 $5" = "--autostart=false --timeout 3s -S $REX_SERVER" || exit 5\n'
                "shift 5\n"
                'if [ "$*" = "whoami --json" ]; then\n'
                '  printf \'{"endpoint":"%s","host_id":"fixture","session_id":"session:fixture","block_id":"%s"}\\n\' "$REX_SERVER" "$REX_BLOCK"\n'
                'else test "$*" = "focus -s session:fixture block:fixture"; fi\n'
            )
            fake.chmod(0o700)
            env["PATH"] = f"{root}:{env['PATH']}"
            run(resume, env=env, cwd=root, ok=False)
            assert not directory.exists() and not audit.exists()
            owner = subprocess.Popen(launch, env=env, cwd=root)

        live = until(discover)
        assert live["version"] == 1 and live["acp_session_id"] == "saved-acp-session"
        assert live["rex"]["session_id"] == session and live["rex"]["block_id"] == block
        assert json.loads(run([binary, str(directory), "discover"], env=env)) == live
        run([binary, str(directory), "focus"], env=env)
        if real:
            state = json.loads(run(rex + ["session", "inspect", session, "--json"], env=env))
            window = next(w for w in state["windows"] if w["window_id"] == state["active_window_id"])
            assert window["focused_block_id"] == block
            # Explicit competing launch goes through Rex and must fail before starting an agent.
            for command in (resume, launch):
                run(rex + [
                    "run", "-s", session, "-c", str(root), "--shell=none",
                    "--focus=false", "--wait", "--", *command,
                ], env=env, ok=False)
        else:
            for command in (resume, launch):
                assert "Cannot claim Rat owner" in run(command, env=env, cwd=root, ok=False)

        if mode == "chat":
            if sys.platform == "darwin":
                if real:
                    viewer = json.loads(run(rex + [
                        "run", "-s", session, "-c", str(root), "--json", "--focus=false",
                        "--shell=none", "--", "/bin/sleep", "120",
                    ], env=env))
                    viewer_block = viewer["block_ids"][0]
                else:
                    viewer_block = "block:viewer"
                terminal_chat(chat, directory, env, "denial", b"\x1bOQ", reply=b"Rejected by you.",
                              viewer_block=viewer_block)
                terminal_chat(chat, directory, env, "approval", b"\x1bOP", reply=b"Allowed by you.",
                              prior=b"Rejected by you.", viewer_block=viewer_block)
                def cancelled():
                    turn = client("events", cursor=0)["turn"]
                    return turn and not turn["active"] and turn["stop_reason"] == "cancelled"

                terminal_chat(chat, directory, env, "interrupt", b"\x1b[19~",
                              prior=b"Allowed by you.", cancelled=cancelled, viewer_block=viewer_block)
            else:
                for cursor, (prompt, option) in enumerate([("denial", "reject"), ("approval", "allow")], 1):
                    with connect("submit", text=prompt) as stream:
                        turn = until(pending_turn)
                        question, = turn["permissions"]
                        assert client("select_permission", turn_id=turn["id"],
                                      permission_id=question["permission_id"],
                                      option_id=option) == {"queued": True}
                        assert receive(stream) == {"result": {"cursor": cursor}}
                with connect("submit", text="interrupt") as stream:
                    turn = until(pending_turn)
                    assert client("stop", turn_id=turn["id"]) == {"queued": True}
                    assert receive(stream) == {"error": "ACP turn cancelled"}
            stopped = client("events", cursor=0)["turn"]
            assert stopped["stop_reason"] == "cancelled" and stopped["permissions"] == []
            assert client("submit", text="next") == {"cursor": 4}
            denied, allowed, interrupted, following = client("replay", cursor=0)["turns"]
            assert denied["prompt"] == "denial" and "Rejected by you." in denied["reply"]
            assert allowed["prompt"] == "approval" and "Allowed by you." in allowed["reply"]
            assert interrupted == {"prompt": "interrupt", "reply": "Streaming before permission… "}
            assert following["prompt"] == "next" and "Reply to next" in following["reply"]
            lines = audit.read_text().splitlines()
            assert lines[2:7] == ["prompt:denial", "choice:reject", "prompt:approval", "choice:allow",
                                  "prompt:interrupt"], lines
            assert sorted(lines[7:9]) == ["choice:cancelled", "stop"] and lines[9:] == ["prompt:next"], lines
            return

        if mode.startswith("rich-"):
            image_allowed = mode in {"rich-both", "rich-image"}
            context_allowed = mode in {"rich-both", "rich-context"}
            assert live["prompt_capabilities"] == {
                "resourceLink": True, "image": image_allowed, "embeddedContext": context_allowed, "audio": False,
            }
            reference = {"type": "resource_link", "uri": (root / "missing file.txt").as_uri(),
                         "name": "missing file.txt", "size": 12}
            embedded = {"type": "resource", "uri": (root / "missing-context.md").as_uri(),
                        "text": "explicit context"}
            # Obtain a valid bounded image emitted by this fake agent over the actual wire.
            assert client("submit", text="legacy text") == {"cursor": 1}
            baseline = client("replay", cursor=0)
            assert baseline["turns"][0]["prompt"] == "legacy text"
            prior = client("replay", cursor=0, rich=True)["turns"][0]["content"]["reply"]
            assert [item["content"]["type"] for item in prior] == [
                "text", "text", "image", "resource_link", "resource", "text",
            ]
            if canary is not None:
                assert prior[2]["content"]["uri"].startswith(env["RAT_FIXTURE_CANARY"] + "/")
            image = {key: prior[2]["content"][key] for key in ("type", "data", "mimeType")}
            assert base64.b64decode(image["data"]).startswith(b"\x89PNG")
            journal = directory / "journal"
            before = journal.read_bytes()
            prompts = audit.read_text().count("rich-prompt:")
            for invalid in [
                {**reference, "uri": "https://example.invalid/file.txt"},
                {**reference, "uri": "file://otherhost/file.txt"},
                {**reference, "uri": "file:///fixture/%2e%2e/missing%20file.txt"},
                {**reference, "uri": "file:///fixture%2fmissing%20file.txt"},
                {**reference, "name": "different.txt"},
                {**reference, "uri": "file:///fixture/app.exe", "name": "app.exe"},
                {**reference, "size": 16 * 1024 * 1024 + 1},
            ]:
                client("submit", text="invalid", attachments=[invalid], error="Invalid ACP attachment")
            if image_allowed:
                for invalid in [
                    {**image, "mimeType": "image/svg+xml"},
                    {**image, "mimeType": "image/jpeg"},
                    {**image, "data": "%%%%"},
                    {**image, "data": base64.b64encode(b"\xff\xd8\xff\xff\xd9").decode(), "mimeType": "image/jpeg"},
                ]:
                    client("submit", text="invalid", attachments=[invalid], error="Invalid ACP attachment")
            else:
                client("submit", text="", attachments=[image], error="Agent does not support prompt images")
            if context_allowed:
                client("submit", text="", attachments=[{**embedded, "text": "a" * 65537}],
                       error="Invalid ACP attachment")
            else:
                client("submit", text="", attachments=[embedded], error="Agent does not support embedded file context")
            with connect("submit", text="unsupported audio", attachments=[{"type": "audio", "data": "AA=="}]) as stream:
                assert "unknown variant" in receive(stream)["error"]
            assert journal.read_bytes() == before and audit.read_text().count("rich-prompt:") == prompts

            attachments = [reference] + ([embedded] if context_allowed else []) + ([image] if image_allowed else [])
            assert client("submit", text="", attachments=attachments) == {"cursor": 2}
            wire_prompt = [line for line in audit.read_text().splitlines() if line.startswith("rich-prompt:")][-1]
            wire_blocks = json.loads(wire_prompt.removeprefix("rich-prompt:"))
            assert [item["type"] for item in wire_blocks] == [item["type"] for item in attachments]
            assert wire_blocks[0]["uri"] == reference["uri"]
            assert not (root / "missing file.txt").exists()
            assert not (root / "never-written.txt").exists()
            for rpc in ["blocked-read", "blocked-write", "blocked-terminal"]:
                until(lambda: audit.read_text().splitlines().count(rpc) == 2)
            replay = client("replay", cursor=1, rich=True)
            assert replay["turns"][0]["content"]["reply"] == prior
            assert replay["turns"][0]["content"]["prompt"] == wire_blocks
            assert client("replay", cursor=0, rich=True)["more"]
            assert not replay["more"]
            events = client("events", cursor=0)["turn"]["events"]
            assert [event["kind"] for event in events] == [
                "assistant_text", "assistant_text", "rich_content", "rich_content",
                "rich_content", "tool_call", "rich_content",
            ]
            if real:
                (root / "restart").touch()
            else:
                stop(owner)
                owner = subprocess.Popen(resume, env=env, cwd=elsewhere)
            until(lambda: reopen in audit.read_text().splitlines())
            assert until(discover) == live
            assert client("replay", cursor=1, rich=True) == replay
            if real and capture and mode == "rich-both":
                capture_env = {**env, "RAT_REX": rex[0], "RAT_OWNER_ROOT": str(root),
                               "RAT_OWNER_REX_ENDPOINT": endpoint}
                output = Path(os.environ["RAT_TEST_CAPTURE_OUT"])
                args = [capture, "render-owner-fixture", str(directory), session, block, live["acp_session_id"]]
                run([*args, str(output / "rat-rich-replay.png"), "replay"], env=capture_env, timeout=25)
                (root / "workspace-report.pdf").write_bytes(b"%PDF-1.4\n")
                (root / "fixture-notes.md").write_text("Synthetic attachment for the production composer")
                (root / "fixture-image.png").write_bytes(base64.b64decode(image["data"]))
                run([*args, str(output / "rat-rich-composer.png"), "composer"], env=capture_env, timeout=25)
                with connect("submit", text="rich live", attachments=attachments) as stream:
                    turn = until(pending_turn)
                    run([*args, str(output / "rat-rich-live.png")], env=capture_env, timeout=25)
                    prompt = turn["permissions"][0]
                    client("select_permission", turn_id=turn["id"], permission_id=prompt["permission_id"],
                           option_id="allow-fixture")
                    assert receive(stream)["result"]["cursor"] == 3
                assert not select.select([canary], [], [], 0.2)[0], "SwiftUI fetched an agent URI"
            print(f"{'Real isolated Rex' if real else 'Hosted Rex fixture'} rich ACP gates: {mode}")
            return

        assert client("submit", text="one") == {"cursor": 1}
        old_turn = client("events", cursor=0)["turn"]["id"]
        first = client("replay", cursor=0)
        assert first == {"cursor": 1, "turns": [{"prompt": "one", "reply": "reply one"}]}
        assert client("replay", cursor=0) == first
        assert client("replay", cursor=1) == {"cursor": 1, "turns": []}
        assert audit.read_text().splitlines() == [
            f"spawn:{mode}", "initialize:1", "session/new", "session/prompt:saved-acp-session:one",
        ]

        saved_journal = (directory / "journal").read_bytes()
        if real:
            (root / "restart").touch()
        else:
            stop(owner)
            for operation in ("discover", "focus"):
                run([binary, str(directory), operation], env=env, ok=False)
            run(launch, env=env, cwd=root, ok=False)
            wrong = {**env, "REX_BLOCK": "block:wrong"}
            assert "Rex origin differs" in run(resume, env=wrong, cwd=root, ok=False)
            assert reopen not in audit.read_text()
            owner = subprocess.Popen(resume, env=env, cwd=elsewhere)
        until(lambda: reopen in audit.read_text().splitlines())
        assert until(discover) == live
        assert (directory / "journal").read_bytes() == saved_journal
        assert client("events", cursor=0) == {"turn": None}
        assert client("replay", cursor=0) == first
        assert client("replay", cursor=0) == first
        assert client("replay", cursor=1) == {"cursor": 1, "turns": []}
        assert client("submit", text="two") == {"cursor": 2}
        assert client("replay", cursor=1) == {
            "cursor": 2, "turns": [{"prompt": "two", "reply": "reply two"}],
        }
        with connect("submit", text="permission fixture"):
            approval = until(pending_turn)
            assert approval["active"] and not approval["stopping"]
            assert approval["events"] == [
                {"kind": "assistant_text", "text": "before permission; "},
                {"kind": "tool_call", "tool_call_id": "fixture-tool",
                 "title": "Inspect fixture file", "status": "pending"},
            ]
        # The submitter detached. Reconnect to the same pending question before choosing.
        assert client("discover") == live
        assert client("events", turn_id=approval["id"], cursor=approval["cursor"])["turn"]["permissions"] == approval["permissions"]
        question, = approval["permissions"]
        assert question["tool_call"]["toolCallId"] == "fixture-tool"
        assert [(option["optionId"], option["kind"]) for option in question["options"]] == [
            ("allow-fixture", "allow_once"), ("reject-fixture", "reject_once"),
        ]
        selection = {"turn_id": approval["id"], "permission_id": question["permission_id"]}
        client("submit", text="duplicate", error="Rat owner is busy")
        client("select_permission", **selection, option_id="invented", error="Unknown permission option")
        client("select_permission", **{**selection, "turn_id": old_turn}, option_id="allow-fixture",
               error="No matching active turn")
        assert "permission:live:selected" not in audit.read_text()
        assert client("select_permission", **selection, option_id="allow-fixture") == {"queued": True}
        until(lambda: not client("events", cursor=0)["turn"]["active"])
        assert client("replay", cursor=2) == {
            "cursor": 3, "turns": [
                {"prompt": "permission fixture", "reply": "before permission; after permission"},
            ],
        }
        completed = client("events", turn_id=approval["id"], cursor=approval["cursor"])["turn"]
        assert completed["stop_reason"] == "end_turn" and not completed["active"]
        assert completed["permissions"] == [] and completed["events"] == [
            {"kind": "tool_call_update", "tool_call_id": "fixture-tool", "title": None,
             "status": "completed"},
            {"kind": "assistant_text", "text": "after permission"},
        ]
        with connect("submit", text="stop fixture") as stream:
            turn = until(pending_turn)
            client("stop", turn_id=approval["id"], error="No matching active turn")
            client("select_permission", **selection, option_id="allow-fixture",
                   error="No matching active turn")
            assert client("stop", turn_id=turn["id"]) == {"queued": True}
            stopping = client("events", turn_id=turn["id"], cursor=turn["cursor"])["turn"]
            assert stopping["active"] and stopping["stopping"]
            assert stopping["stop_reason"] is None and stopping["permissions"] == []
            client("select_permission", turn_id=turn["id"],
                   permission_id=turn["permissions"][0]["permission_id"], option_id="allow-fixture",
                   error="No matching active turn")
            (root / "confirm-stop").touch()
            assert receive(stream) == {"error": "ACP turn cancelled"}
        stopped = client("events", turn_id=turn["id"], cursor=turn["cursor"])["turn"]
        assert stopped["stop_reason"] == "cancelled" and not stopped["active"] and not stopped["stopping"]
        assert stopped["permissions"] == [] and stopped["events"] == []
        assert client("replay", cursor=3) == {
            "cursor": 4, "turns": [{"prompt": "stop fixture", "reply": "before permission; "}],
        }
        assert client("submit", text="after stop") == {"cursor": 5}
        lines = audit.read_text().splitlines()
        assert lines == [
            f"spawn:{mode}", "initialize:1", "session/new", "session/prompt:saved-acp-session:one",
            f"spawn:{mode}", "initialize:1", reopen,
            *(["load-history:replayed"] if mode == "lifecycle-load" else []),
            "session/prompt:saved-acp-session:two",
            "session/prompt:saved-acp-session:permission fixture", "permission:foreign:cancelled",
            "permission:live:selected:allow-fixture",
            "session/prompt:saved-acp-session:stop fixture", "permission:foreign:cancelled",
            "session/cancel:saved-acp-session", "permission:live:cancelled",
            "session/prompt:saved-acp-session:after stop",
        ], lines
        print(("Real isolated Rex" if real else "Hosted Rex fixture") + " ACP audit: " + " | ".join(lines))
    finally:
        if owner is not None:
            stop(owner)
        if server is not None:
            stop(server)
        if canary is not None:
            canary.close()


with tempfile.TemporaryDirectory(prefix="rr-") as temp:
    exercise(Path(temp).resolve(), sys.argv[1], os.environ.get("RAT_TEST_REAL_REX") == "1", sys.argv[2])
