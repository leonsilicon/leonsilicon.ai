"""end-leftover.sh: what a stopped daemon left behind is asked to end, then killed."""

from __future__ import annotations

import os
import re
import signal
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "src" / "end-leftover.sh"


def leftover(script: Path, deaf: bool = False) -> subprocess.Popen:
    """A process whose command line is the interpreter and `script`, as a daemon's is."""
    code = "import signal, time\n"
    if deaf:
        code += "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
    code += "print('up', flush=True)\ntime.sleep(60)\n"
    script.write_text(code, encoding="utf-8")
    process = subprocess.Popen([sys.executable, str(script)], stdout=subprocess.PIPE)
    assert process.stdout is not None
    process.stdout.readline()  # Its signal handling is in place.
    return process


def pattern(script: Path) -> str:
    # The interpreter's path differs by platform (macOS runs a framework binary), its name does not.
    return f"^[^ ]*[Pp]ython[^ ]* {script}$"


def end(*args: str) -> tuple[int, float]:
    started = time.monotonic()
    code = subprocess.run(["sh", str(SCRIPT), *args], timeout=30).returncode
    return code, time.monotonic() - started


class DropIns(unittest.TestCase):
    """The patterns the deploy script writes into the daemons' units."""

    DEPLOY = (SCRIPT.parent.parent / "_deploy-paperclip-watchdog.sh").read_text(encoding="utf-8")

    def patterns(self, unit: str) -> list[str]:
        start = self.DEPLOY.index(f"robust {unit} ")
        block = self.DEPLOY[start : self.DEPLOY.index("\n  robust ", start + 1)]
        return re.findall(r"end-leftover \d+ '([^']+)'", block)

    def test_the_orca_link_is_ended_whoever_started_it_and_the_agents_tools_are_not(self):
        link = self.patterns("orca-device")[0]
        ours = "node /paperclip/orca-device/app/orca-device.mjs link"
        # The agent's Orca tools start a link under node's full path when none runs.
        theirs = "/usr/local/bin/node /paperclip/orca-device/app/orca-device.mjs link"
        tools = "/usr/local/bin/node /paperclip/orca-device/app/orca-device.mjs mcp"
        client = "/usr/bin/docker exec -u node paperclip node /paperclip/orca-device/app/orca-device.mjs link"
        self.assertTrue(re.search(link, ours))
        self.assertTrue(re.search(link, theirs))
        self.assertFalse(re.search(link, tools))
        self.assertFalse(re.search(link, client), "the unit's own `docker exec` is not what is left over")

    def test_the_muse_daemon_is_asked_at_each_stop_as_well_as_before_each_start(self):
        self.assertIn('robust muse-gadget "$app/end-leftover 25 $muse" "stop:$app/end-leftover 25 $muse"', self.DEPLOY)
        self.assertIn("stop:*) printf 'ExecStop=-%s\\n'", self.DEPLOY)


class EndLeftover(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.script = Path(self.dir.name).resolve() / f"leftover-{uuid.uuid4().hex}.py"
        self.processes: list[subprocess.Popen] = []

    def tearDown(self):
        for process in self.processes:
            if process.poll() is None:
                process.kill()
            process.wait()
            if process.stdout:
                process.stdout.close()
        self.dir.cleanup()

    def start(self, deaf: bool = False, script: Path | None = None) -> subprocess.Popen:
        process = leftover(script or self.script, deaf)
        self.processes.append(process)
        return process

    def test_a_process_that_listens_is_asked_and_not_killed(self):
        process = self.start()
        code, took = end("5", pattern(self.script))
        self.assertEqual(code, 0)
        self.assertEqual(process.wait(timeout=5), -signal.SIGTERM)
        self.assertLess(took, 4, "it returns as soon as the process is gone")

    def test_a_process_that_ignores_the_request_is_killed_after_the_wait(self):
        process = self.start(deaf=True)
        code, took = end("1", pattern(self.script))
        self.assertEqual(code, 0)
        self.assertEqual(process.wait(timeout=5), -signal.SIGKILL)
        self.assertGreaterEqual(took, 0.9)

    def test_a_frozen_process_is_killed(self):
        # What a hung daemon looks like: it takes no signal but SIGKILL.
        process = self.start()
        os.kill(process.pid, signal.SIGSTOP)
        code, took = end("1", pattern(self.script))
        self.assertEqual(code, 0)
        ended_by = process.wait(timeout=5)
        if sys.platform.startswith("linux"):
            # Linux, where the daemons run, keeps the request pending while the process is stopped.
            self.assertGreaterEqual(took, 0.9, "the request alone does not end it")
            self.assertEqual(ended_by, -signal.SIGKILL)
        else:
            # macOS ends a stopped process on the request itself.
            self.assertIn(ended_by, (-signal.SIGKILL, -signal.SIGTERM))

    def test_every_pattern_is_ended_and_other_processes_are_left(self):
        second_script = self.script.with_name(f"second-{uuid.uuid4().hex}.py")
        other_script = self.script.with_name(f"other-{uuid.uuid4().hex}.py")
        first = self.start()
        second = self.start(deaf=True, script=second_script)
        bystander = self.start(script=other_script)
        code, _ = end("1", pattern(self.script), "^no-such-command-line", pattern(second_script))
        self.assertEqual(code, 0)
        self.assertEqual(first.wait(timeout=5), -signal.SIGTERM)
        self.assertEqual(second.wait(timeout=5), -signal.SIGKILL)
        self.assertIsNone(bystander.poll(), "a process that matches no pattern keeps running")

    def test_nothing_to_end_is_not_an_error(self):
        self.assertEqual(end("1", pattern(self.script))[0], 0)
        self.assertEqual(end()[0], 0)
        self.assertEqual(end("3")[0], 0)


if __name__ == "__main__":
    unittest.main()
