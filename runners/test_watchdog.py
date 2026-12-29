import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import runner_watchdog as w

KEY = ("example-org/demo", 2, 1, 3)
CONFIG = dict(agentId=4, agentName="unit")
JOB = dict(id=3, run_id=2, run_attempt=1, runner_id=4, runner_name="unit",
           status="completed", conclusion="cancelled", completed_at="2026-01-01T00:00:00Z")
MESSAGE = b"INFO Worker] Job message:\n" + json.dumps({"contextData": {
    "github": {"d": [{"k": "repository", "v": KEY[0]}, {"k": "run_id", "v": "2"},
                     {"k": "run_attempt", "v": "1"}]},
    "job": {"d": [{"k": "check_run_id", "v": 3.0}]}}}).encode()


@patch.object(w, "ORG", "example-org")
class WatchdogTests(unittest.TestCase):
    def test_watchdog_requires_a_configured_matching_organisation(self):
        for org in ("", "different-org"):
            with patch.object(w, "ORG", org), self.assertRaises(ValueError):
                w.identity(io.BytesIO(MESSAGE))

    def test_require_exact_assignment_and_grace(self):
        end = 1767225600
        self.assertEqual(w.identity(io.BytesIO(MESSAGE + b'\nstep output')), KEY)
        self.assertFalse(w.finished(JOB, KEY, CONFIG, end + 299))
        self.assertTrue(w.finished(JOB, KEY, CONFIG, end + 301))
        for field in ("id", "run_id", "run_attempt", "runner_name", "runner_id", "status", "conclusion"):
            self.assertFalse(w.finished({**JOB, field: None}, KEY, CONFIG, end + 301))

    def test_check_revalidates_before_restart(self):
        with tempfile.TemporaryDirectory() as d, patch.object(w, "ROOT", Path(d)):
            token = ("runner-2", 0)
            folder = Path(d) / token[0]
            (folder / "_diag").mkdir(parents=True)
            (folder / ".runner").write_text(json.dumps(CONFIG))
            log = folder / "_diag/Worker_1.log"
            log.write_bytes(MESSAGE)
            proc = Path(d) / "1"
            (proc / "fd").mkdir(parents=True)
            (proc / "fd/1").symlink_to(log)
            calls = []
            with patch.object(w, "worker", side_effect=[None, ("runner-2", 1), token]), \
                 patch.object(w.time, "time", return_value=1767226000):
                for _ in range(3):
                    w.check(proc, token, lambda *_: JOB, calls.append)
            self.assertEqual(calls, ["runner-2"])
            with self.assertRaises(TimeoutError):
                w.check(proc, token, unittest.mock.Mock(side_effect=TimeoutError), calls.append)
            self.assertEqual(calls, ["runner-2"])
