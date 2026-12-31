import argparse
from contextlib import nullcontext, redirect_stderr, redirect_stdout
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import MagicMock, patch

import presenter


class PromptTests(unittest.TestCase):
    def test_replaced_socket_and_wrong_connected_peer_reject_before_writing(self):
        instance = {"paths": [1, 2, 3, 4, 5], "peer": 21}
        with patch.object(presenter, "owner_paths", return_value=[1, 2, 3, 6, 7]), \
                patch.object(presenter.socket, "socket") as socket:
            with self.assertRaisesRegex(ValueError, "directory or socket changed"):
                with presenter.owner_connection("/fixture", instance):
                    self.fail("connection unexpectedly accepted")
            socket.assert_not_called()

        with patch.object(presenter, "owner_paths", return_value=instance["paths"]), \
                patch.object(presenter, "peer_pid", return_value=22), \
                patch.object(presenter.socket, "socket") as socket:
            stream = socket.return_value.__enter__.return_value
            with self.assertRaisesRegex(ValueError, "Connected owner changed"):
                with presenter.owner_connection("/fixture", instance):
                    self.fail("replacement peer unexpectedly accepted")
            stream.sendall.assert_not_called()

    def test_peer_pid_of_a_real_unix_socket(self):
        near, far = presenter.socket.socketpair(presenter.socket.AF_UNIX)
        with near, far:
            self.assertEqual(presenter.peer_pid(near), os.getpid())

    def test_cancel_changed_binding_and_unconfirmed_response(self):
        for confirm, replacement, expected_calls in (("n", False, 0), ("y", True, 0), ("y", False, 1)):
            with self.subTest(confirm=confirm, replacement=replacement), tempfile.TemporaryDirectory() as tmp, \
                    redirect_stdout(io.StringIO()):
                view = Path(tmp)
                record = view / "view.json"
                binding = {"acp_session_id": "fixture"}
                record.write_text(json.dumps({
                    "state": "/fixture", "instance": {"paths": [1, 2, 3, 4, 5], "peer": 21}, "binding": binding,
                }))
                record.chmod(0o600)
                after = {"acp_session_id": "replacement"} if replacement else binding
                stream = MagicMock()
                with patch.object(presenter.sys, "platform", "darwin"), \
                        patch.object(presenter.sys.stdin, "isatty", return_value=True), \
                        patch.object(presenter.sys.stdout, "isatty", return_value=True), \
                        patch.object(presenter, "view_socket", return_value=view.stat()), \
                        patch.object(presenter, "current_block"), \
                        patch.object(presenter, "connected_binding", side_effect=[(binding, None), (after, None)]), \
                        patch.object(presenter, "owner_connection", return_value=nullcontext((stream, None))), \
                        patch("builtins.input", side_effect=['literal $(test) <script> café', confirm]), \
                        patch.object(presenter, "exchange", side_effect=TimeoutError) as exchange:
                    receipts = io.StringIO()
                    with redirect_stderr(receipts):
                        if replacement:
                            with self.assertRaisesRegex(ValueError, "binding changed"):
                                presenter.prompt_view(argparse.Namespace(view=view))
                        elif confirm == "y":
                            self.assertEqual(presenter.prompt_view(argparse.Namespace(view=view)), 1)
                            self.assertIn("Check replay", receipts.getvalue())
                        else:
                            self.assertEqual(presenter.prompt_view(argparse.Namespace(view=view)), 0)
                    self.assertEqual(exchange.call_count, expected_calls)
                    if expected_calls:
                        self.assertEqual(json.loads(exchange.call_args.args[1]), {
                            "op": "submit", "text": "literal $(test) <script> café",
                        })


if __name__ == "__main__":
    unittest.main()
