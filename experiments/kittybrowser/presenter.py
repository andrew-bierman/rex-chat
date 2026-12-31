#!/usr/bin/env python3
"""Use a read-only KittyBrowser view and a separate Rex terminal prompt."""
import argparse
from contextlib import contextmanager
import fcntl
import html
import json
import os
from pathlib import Path
import shlex
import shutil
import socket
import stat
import struct
import subprocess
import sys
import tempfile


HERE = Path(__file__).resolve().parent
NAME = "rat"
ORIGIN = ("endpoint", "host_id", "session_id")
OWNER_LOCATION = (*ORIGIN, "block_id")
MAX_REQUEST = 64 * 1024
CHROME_FLAGS = "--use-mock-keychain --disable-background-networking --disable-component-update --disable-sync"


def absolute(value):
    path = Path(value)
    if not path.is_absolute():
        raise argparse.ArgumentTypeError("use an absolute path")
    return path


def output(args, *, text=None, env=None, timeout=20):
    result = subprocess.run(args, input=text, env=env, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        raise ValueError(f"{Path(args[0]).name} failed. Check that the local owner or view is available.")
    return result.stdout


def local_location(location):
    return (
        isinstance(location, dict)
        and all(isinstance(location.get(key), str) and location[key] for key in OWNER_LOCATION)
        and location["endpoint"].startswith("unix://")
        and location["session_id"].startswith("session:")
        and location["block_id"].startswith("block:")
    )


def current_block():
    endpoint, block = os.environ.get("REX_SERVER", ""), os.environ.get("REX_BLOCK", "")
    if not block.startswith("block:") or (endpoint and not endpoint.startswith("unix://")):
        raise ValueError("Run from a local Rex block in the owner's session.")
    cmd = ["rex", "--autostart=false", "--timeout", "3s"]
    if endpoint:
        cmd.extend(["-S", endpoint])
    cmd.extend(["whoami", "--json"])
    location = json.loads(output(cmd, timeout=4))
    if not local_location(location) or location["block_id"] != block:
        raise ValueError("Rex did not confirm the current block.")
    return location


def owner_request(config, request):
    return json.loads(output(
        [config["owner"], config["state"], "request"], text=json.dumps(request),
    ))


def check_binding(binding, presenter):
    if (
        not isinstance(binding, dict) or binding.get("version") != 1
        or not isinstance(binding.get("acp_session_id"), str) or not binding["acp_session_id"]
        or not local_location(binding.get("rex"))
    ):
        raise ValueError("Unsupported Rex owner binding.")
    rex = binding["rex"]
    if any(rex[key] != presenter[key] for key in ORIGIN) or rex["block_id"] == presenter["block_id"]:
        raise ValueError("Use a separate block in the owner's exact Rex session.")
    return binding


def discover(config, presenter):
    return check_binding(owner_request(config, {"op": "discover"}), presenter)


def owner_paths(state):
    directory = Path(state)
    entry = directory.lstat()
    endpoint = (directory / "sock").lstat()
    if (
        not stat.S_ISDIR(entry.st_mode) or entry.st_uid != os.getuid() or entry.st_mode & 0o077
        or not stat.S_ISSOCK(endpoint.st_mode) or endpoint.st_uid != os.getuid()
    ):
        raise ValueError("Expected the owner's private directory and local socket.")
    return [entry.st_dev, entry.st_ino, endpoint.st_dev, endpoint.st_ino, endpoint.st_ctime_ns]


def peer_pid(stream):
    """PID of the process on the other end of a connected Unix socket."""
    if sys.platform == "linux":
        # struct ucred { pid_t pid; uid_t uid; gid_t gid; }
        ucred = stream.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
        return struct.unpack("3i", ucred)[0]
    # macOS sys/un.h: SOL_LOCAL = 0, LOCAL_PEERPID = 2.
    return stream.getsockopt(0, 2)


@contextmanager
def owner_connection(state, expected=None):
    paths = owner_paths(state)
    if expected is not None and paths != expected["paths"]:
        raise ValueError("Owner directory or socket changed. Reopen the view.")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as stream:
        stream.settimeout(4)
        stream.connect(str(Path(state) / "sock"))
        peer = peer_pid(stream)
        current = {"paths": paths, "peer": peer}
        if peer <= 0 or paths != owner_paths(state) or (expected is not None and current != expected):
            raise ValueError("Connected owner changed. Reopen the view.")
        yield stream, current


def exchange(stream, request, timeout):
    stream.sendall(request)
    stream.shutdown(socket.SHUT_WR)
    stream.settimeout(timeout)
    with stream.makefile("rb") as response:
        envelope = json.loads(response.read(MAX_REQUEST + 1))
    return envelope.get("result") if isinstance(envelope, dict) else None


def connected_binding(config, presenter, expected=None):
    with owner_connection(config["state"], expected) as (stream, instance):
        binding = check_binding(exchange(stream, b'{"op":"discover"}', 4), presenter)
    return binding, instance


def browser_environment(view, config):
    env = {key: os.environ[key] for key in ("TERM", "TERM_PROGRAM", "COLORTERM", "LANG") if key in os.environ}
    return {
        **env, "HOME": str(view), "PATH": "/usr/bin:/bin",
        "KB_CHROME": config["chrome"], "KB_CHROME_ARGS": CHROME_FLAGS,
    }


def private_path(path, kind, mode):
    info = path.lstat()
    if not kind(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != mode:
        raise ValueError(f"Expected private local path {path} with mode {mode:04o}.")
    return info


def page(config, presenter):
    binding = config["binding"]
    if discover(config, presenter) != binding:
        raise ValueError("Rex owner binding changed. Reopen the view for the intended owner.")
    replay = owner_request(config, {"op": "replay", "cursor": 0})
    turns = replay.get("turns") if isinstance(replay, dict) else None
    if (
        not isinstance(turns, list) or replay.get("cursor") != len(turns)
        or not all(isinstance(turn, dict) and isinstance(turn.get("prompt"), str)
                   and isinstance(turn.get("reply"), str) for turn in turns)
    ):
        raise ValueError("Invalid completed-turn replay.")
    if discover(config, presenter) != binding:
        raise ValueError("Rex owner binding changed during replay.")
    articles = []
    for turn in turns:
        for role, field in (("You", "prompt"), ("Assistant", "reply")):
            articles.append(f'<article class="{field}"><h2>{role}</h2><p>{html.escape(turn[field])}</p></article>')
    messages = "\n".join(articles) or '<p class="empty">No completed turns yet.</p>'
    return f"""<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Rat · Read-only conversation</title>
<style>{(HERE / 'chat.css').read_text()}</style>
<header><h1>Rat</h1><span>Read-only</span></header>
<main aria-label="Completed turns">{messages}</main>
</html>
"""


def write_page(view, contents):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=view, delete=False) as temp:
        try:
            temp.write(contents)
            temp.close()
            os.replace(temp.name, view / "chat.html")
        finally:
            Path(temp.name).unlink(missing_ok=True)


def open_view(args):
    view = args.view.resolve()
    if len(os.fsencode(view / ".kittybrowser" / f"kb-{NAME}.sock")) > 103:
        raise ValueError("Use a shorter absolute view path, for example under /tmp.")
    if output([args.kb, "--version"], env={"PATH": "/usr/bin:/bin"}).strip() != "kb 0.3.0":
        raise ValueError("Expected a verified KittyBrowser v0.3.0 executable.")
    if not args.chrome.is_file() or not os.access(args.chrome, os.X_OK):
        raise ValueError("Supply the installed Chrome executable.")
    presenter = current_block()
    config = {key: str(getattr(args, key)) for key in ("owner", "state", "kb", "chrome")}
    if sys.platform == "darwin":
        config["state"] = str(args.state.resolve(strict=True))
        config["binding"], config["instance"] = connected_binding(config, presenter)
    else:
        config["binding"] = discover(config, presenter)
    contents = page(config, presenter)
    view.mkdir(mode=0o700)
    try:
        record = view / "view.json"
        record.touch(mode=0o600, exist_ok=False)
        record.write_text(json.dumps(config), encoding="utf-8")
        write_page(view, contents)
        command = shlex.join([sys.executable, str(HERE / "presenter.py"), "refresh", str(view)])
        print(f"Refresh from another block in this Rex session:\n  {command}", flush=True)
        if "instance" in config:
            prompt = shlex.join([sys.executable, str(HERE / "presenter.py"), "prompt", str(view)])
            print(f"Send one prompt from another block:\n  {prompt}", flush=True)
        return subprocess.run(
            [args.kb, "--name", NAME, "--scale", "1", (view / "chat.html").as_uri()],
            env=browser_environment(view, config),
        ).returncode
    finally:
        shutil.rmtree(view)


def view_socket(view):
    directory = view / ".kittybrowser"
    private_path(directory, stat.S_ISDIR, 0o700)
    return private_path(directory / f"kb-{NAME}.sock", stat.S_ISSOCK, 0o600)


def refresh_view(args):
    private_path(args.view, stat.S_ISDIR, 0o700)
    view = args.view.resolve()
    view_socket(view)
    with (view / "view.json").open(encoding="utf-8") as record:
        fcntl.flock(record, fcntl.LOCK_EX | fcntl.LOCK_NB)
        config = json.load(record)
        contents = page(config, current_block())
        write_page(view, contents)
        output([config["kb"], "ctl", "-i", NAME, "open", view / "chat.html"],
               env=browser_environment(view, config))
    print("Rat view refreshed.")
    return 0


def prompt_view(args):
    if sys.platform != "darwin":
        raise ValueError("Prompt is supported on macOS only.")
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        raise ValueError("Run prompt interactively from another block in this Rex session.")
    private_path(args.view, stat.S_ISDIR, 0o700)
    view_instance = view_socket(args.view)
    record_path = args.view / "view.json"
    private_path(record_path, stat.S_ISREG, 0o600)
    with record_path.open(encoding="utf-8") as record:
        fcntl.flock(record, fcntl.LOCK_EX | fcntl.LOCK_NB)
        config = json.load(record)
        instance = config.get("instance")
        if instance is None:
            raise ValueError("Reopen the view to pin its owner before sending a prompt.")
        presenter = current_block()
        binding, _ = connected_binding(config, presenter, instance)
        if binding != config["binding"]:
            raise ValueError("Rex owner binding changed. Reopen the view.")
        text = input("Prompt (one line, blank cancels): ")
        if not text.strip():
            print("Nothing sent.")
            return 0
        request = json.dumps({"op": "submit", "text": text}, ensure_ascii=False).encode("utf-8")
        if len(request) > MAX_REQUEST:
            raise ValueError("The prompt exceeds the owner's 64 KiB request limit.")
        if input("Send to this Rex chat? [y/N] ").lower() != "y":
            print("Nothing sent.")
            return 0

        # The Rust CLI opens a fresh connection for each request. Verify the
        # actual connected peer before sending any submit bytes on that socket.
        if connected_binding(config, current_block(), instance)[0] != binding:
            raise ValueError("Rex owner binding changed. Reopen the view.")
        with owner_connection(config["state"], instance) as (stream, _):
            private_path(record_path, stat.S_ISREG, 0o600)
            live_view = view_socket(args.view)
            if (
                not os.path.samestat(view_instance, live_view)
                or view_instance.st_ctime_ns != live_view.st_ctime_ns
                or not os.path.samestat(os.fstat(record.fileno()), record_path.lstat())
            ):
                raise ValueError("The view changed. Open the prompt again.")
            try:
                result = exchange(stream, request, 130)
            except (OSError, ValueError, KeyboardInterrupt):
                result = None
        if not isinstance(result, dict) or type(result.get("cursor")) is not int or result["cursor"] < 1:
            print("Prompt not confirmed. Check replay before sending anything else.", file=sys.stderr)
            return 1
    print("Turn complete. Run refresh to see it in KittyBrowser.")
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    launch = commands.add_parser("open", help="create a private view directory and open the browser here")
    for name in ("view", "owner", "state", "kb", "chrome"):
        launch.add_argument(name, type=absolute)
    refresh = commands.add_parser("refresh", help="replay completed turns into an existing view")
    refresh.add_argument("view", type=absolute)
    prompt = commands.add_parser("prompt", help="send one confirmed prompt from this Rex terminal")
    prompt.add_argument("view", type=absolute)
    args = parser.parse_args()
    try:
        return {"open": open_view, "refresh": refresh_view, "prompt": prompt_view}[args.command](args)
    except (EOFError, KeyboardInterrupt):
        print("Cancelled. If a prompt was in flight, check replay.", file=sys.stderr)
        return 1
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        print(f"Rat KittyBrowser: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
