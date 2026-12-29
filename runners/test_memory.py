from pathlib import Path
import tempfile
import unittest
from runner_memory import budget, slots, GIB


class SliceTests(unittest.TestCase):
    def test_limits_and_missing_readings(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            self.assertEqual(slots(budget(root), 0, 1), 0)
            (root / "memory.current").write_text(str(4 * GIB))
            (root / "memory.high").write_text(str(7 * GIB))
            (root / "memory.max").write_text(str(9 * GIB))
            self.assertEqual(slots(budget(root), 0.75, 1), 2)
            (root / "memory.high").write_text("max")
            self.assertEqual(slots(budget(root), 0, 1), 5)
            (root / "memory.max").write_text("max")
            self.assertEqual(slots(budget(root), 0, 1), float("inf"))
            (root / "memory.max").write_text("bad")
            self.assertIsNone(budget(root))
