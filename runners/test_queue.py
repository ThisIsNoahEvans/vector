import tempfile
import unittest
from pathlib import Path

from ci_queue import publish, queued, mix
from workloads import capacity, classify
from sample_queue import sample
from unittest.mock import patch


class QueueTests(unittest.TestCase):
    @patch("sample_queue.HOSTS", ("primary", "server"))
    def test_scope_and_recovery(self):
        state = {"tick": 0, "active": {}, "counts": {}}
        jobs = [{"status": "queued", "labels": labels} for labels in [
            ["SELF-hosted"], ["self-hosted", "server"], ["self-hosted", "Linux", "primary"],
            ["ubuntu-latest"], ["self-hosted", "macOS"], ["self-hosted", "server", "docker"]]]
        jobs.append({"status": "in_progress", "labels": ["self-hosted"]})

        def fetch(url):
            if url.startswith("orgs/"):
                return [{"name": "repo", "archived": False}]
            if "/jobs?" in url:
                return {"jobs": jobs}
            return {"workflow_runs": [{"id": 12, "status": "in_progress"}]}

        jobs[0]["name"] = "E2E"
        jobs[1]["name"] = "Secrets"
        self.assertEqual(sample(state, 100, fetch), [2, 3])
        self.assertEqual(state["heavy"], [1, 1])
        self.assertEqual(state["light"], [0, 1])
        jobs.clear()
        self.assertEqual(sample(state, 130, fetch), [0, 0])
        self.assertIsNone(sample(state, 160, lambda url: None))

    def test_workload(self):
        self.assertEqual(classify({"name": "Frontend / Browser tests"}), "heavy")
        self.assertEqual(classify({"name": "Workflows (zizmor)"}), "light")
        self.assertEqual(classify({"name": "build"}), "standard")
        self.assertEqual(capacity(5, 1), 4)
        self.assertEqual(capacity(5, 3), 2)

    def test_expiry(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "sample"
            self.assertEqual(queued(path), 0)
            publish(4, 10, path, 1, 2)
            self.assertEqual(mix(path, 99), (1, 2))
            self.assertEqual(mix(path, 100), (0, 0))
            self.assertEqual(queued(path, 99), 4)
            self.assertEqual(queued(path, 100), 0)
            self.assertEqual(queued(path, 9), 0)
            path.write_text("bad")
            self.assertEqual(queued(path), 0)
