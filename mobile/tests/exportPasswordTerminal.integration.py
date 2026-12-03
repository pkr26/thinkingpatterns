"""Run on POSIX with Python 3 and Node: python3 tests/exportPasswordTerminal.integration.py."""
import json
import os
from pathlib import Path
import pty
import select
import subprocess
import tempfile
import termios
import time
import unittest


MOBILE = Path(__file__).resolve().parents[1]
PASSWORD = b"local-tty-example-Safe19"
# An authenticated v1 journal entry for the synthetic password above.
BUNDLE = {
    "version": 1,
    "user_id": "local-tty-actor",
    "salt": "vXG/8SeJmY7p+VYu1yu5vA==",
    "kdf_params": {"algorithm": "pbkdf2-sha256", "version": 1, "iterations": 100000},
    "entries": [{
        "client_entry_id": "local-record", "content_version": 1,
        "blob": "X4Y0MMYWJewfkwvZtZsGfYhsmZlRoiKOxpnhMuuyd4FXHBuXt95ZeQaBkhqejYjC9JipIMGfhgCNx5AlZU1C8zDNZXd9ZwrNgYvjdrUEjuI=",
    }],
}


class PasswordTerminal(unittest.TestCase):
    def run_prompt(self, submit):
        with tempfile.TemporaryDirectory(prefix="export-prompt-") as scratch:
            directory = Path(scratch)
            bundle = directory / "export.json"
            trace = directory / "stream.jsonl"
            prefix = directory / "opened"
            bundle.write_text(json.dumps(BUNDLE), encoding="utf-8")
            command = [
                "node", "--require", str(MOBILE / "tests/helpers/exportPromptObserver.cjs"),
                str(MOBILE / "tools/decrypt_export.mjs"), "--bundle", str(bundle), "--out", str(prefix),
            ]
            master, slave = pty.openpty()
            try:
                before = termios.tcgetattr(slave)[3]
                with subprocess.Popen(
                    command, stdin=slave, stdout=slave, stderr=slave,
                    env={**os.environ, "MINDPATTERN_PASSWORD": "", "EXPORT_PROMPT_TRACE": str(trace)},
                ) as child:
                    transcript = bytearray()
                    typed = finished = False
                    deadline = time.monotonic() + 10
                    try:
                        while child.poll() is None:
                            if time.monotonic() >= deadline:
                                self.fail("password prompt did not finish")
                            if select.select([master], [], [], 0.01)[0]:
                                transcript.extend(os.read(master, 4096))
                            events = trace.read_text().splitlines() if trace.exists() else []
                            phases = [json.loads(line)["phase"] for line in events]
                            if not typed and "ready" in phases and b"Password (hidden): " in transcript:
                                self.assertFalse(termios.tcgetattr(slave)[3] & termios.ECHO)
                                os.write(master, PASSWORD)
                                typed = True
                            if typed and not finished and "input" in phases:
                                os.write(master, b"\r" if submit else b"\x03")
                                finished = True
                    finally:
                        if child.poll() is None:
                            child.kill()
                            child.wait()
                    while select.select([master], [], [], 0.01)[0]:
                        transcript.extend(os.read(master, 4096))
                self.assertTrue(typed and finished)
                self.assertEqual(termios.tcgetattr(slave)[3], before)
            finally:
                os.close(master)
                os.close(slave)

            self.assertNotIn(PASSWORD, transcript)
            if submit:
                self.assertEqual(child.returncode, 0, transcript)
                entry = json.loads(prefix.with_suffix(".json").read_text())["entries"][0]
                self.assertEqual(entry["decrypted"], {"v": 1, "text": "Authenticated example journal entry"})
            else:
                self.assertEqual(child.returncode, 1)
                self.assertIn(b"password input cancelled", transcript)
                for extension in (".json", ".md", ".audio"):
                    self.assertFalse(prefix.with_suffix(extension).exists())
            events = [json.loads(line) for line in trace.read_text().splitlines()]
            self.assertEqual(events[-1]["phase"], "close")
            self.assertTrue(any(event["phase"] == "input" for event in events))
            for event in events:
                self.assertEqual(event["pending"], 0, "password prompt left unacknowledged output bytes")

    def test_submit_acknowledges_hidden_output(self):
        self.run_prompt(submit=True)

    def test_cancel_acknowledges_hidden_output(self):
        self.run_prompt(submit=False)


if __name__ == "__main__":
    unittest.main()
