import sqlite3
import unittest
from ci_history import record, setup, summary, timestamp, DAY


class HistoryTests(unittest.TestCase):
    def test_timing_scope_and_windows(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        setup(db)
        job = dict(id=1, name="Browser tests", runner_name="server", status="completed",
                   created_at="2026-01-01T00:00:00Z", started_at="2026-01-01T00:00:15Z",
                   completed_at="2026-01-01T00:01:15Z")
        self.assertFalse(record(db, job, {"pc"}))
        self.assertFalse(record(db, dict(job, status="in_progress"), {"server"}))
        for _ in range(2):
            self.assertTrue(record(db, job, {"server"}))
        now = timestamp(job["completed_at"])
        db.execute("INSERT INTO samples VALUES (?,2,3,4,5)", (now,))
        report = summary(db, now)
        self.assertEqual(report["classes"]["heavy"], dict(jobs=1, wait=15, duration=60))
        self.assertEqual(report["days"][0]["memory"], 3)
        self.assertEqual(summary(db, now + DAY)["days"][1]["jobs"], 1)
        self.assertIsNone(summary(db, now + DAY)["days"][0]["wait"])
