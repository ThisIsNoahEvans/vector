import tempfile
import unittest
from pathlib import Path

from ci_queue import publish, queued
from sample_queue import sample


class QueueTests(unittest.TestCase):
    def test_scope_and_recovery(self):
        state = {"tick": 0, "active": {}, "counts": {}}
        jobs = [{"status": "queued", "labels": labels} for labels in [
            ["SELF-hosted"], ["self-hosted", "server"], ["self-hosted", "Linux", "ubuntu-pc"],
            ["ubuntu-latest"], ["self-hosted", "macOS"], ["self-hosted", "server", "docker"]]]
        jobs.append({"status": "in_progress", "labels": ["self-hosted"]})

        def fetch(url):
            if url.startswith("orgs/"):
                return [{"name": "repo", "archived": False}]
            if "/jobs?" in url:
                return {"jobs": jobs}
            return {"workflow_runs": [{"id": 12, "status": "in_progress"}]}

        self.assertEqual(sample(state, 100, fetch), [2, 3])
        jobs.clear()
        self.assertEqual(sample(state, 130, fetch), [0, 0])
        self.assertIsNone(sample(state, 160, lambda url: None))

    def test_expiry(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "sample"
            self.assertEqual(queued(path), 0)
            publish(4, 10, path)
            self.assertEqual(queued(path, 99), 4)
            self.assertEqual(queued(path, 100), 0)
            self.assertEqual(queued(path, 9), 0)
            path.write_text("bad")
            self.assertEqual(queued(path), 0)
