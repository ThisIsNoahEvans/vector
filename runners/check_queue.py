"""Exercise a patched host script with fake systemd, workers and resource readings."""
import sys
import tempfile
from pathlib import Path
from simulate import forbidden, load, tick, subprocess


def verify(script, root):
    m = load(script, "patched")
    m.ROOT, m.STATE = root, root / "state"
    for r in m.BURST:
        (root / r).mkdir()
        (root / r / ".runner").touch()
    case = dict(up=m.BASE, busy=m.BASE[:-2], mem=20, stall=0, young=0)
    m.os.getloadavg = lambda: (1, 1, 1)
    if hasattr(m, "runner_memory"):
        m.runner_memory.budget = lambda: (1, 14)
    m.mix = lambda: (0, 0)
    m.queued = lambda: 0
    assert not tick(m, case, 0)[0]
    m.queued = lambda: 10
    assert len(tick(m, case, 0)[0]) == m.MAX_SCALE_UP_STEP
    assert not tick(m, dict(case, mem=6), 0)[0]
    assert not tick(m, dict(case, stall=15), 0)[0]
    if hasattr(m, "runner_memory"):
        for limit in (7, 14):
            m.runner_memory.budget = lambda: (limit - 0.5, limit)
            full = dict(case, busy=m.BASE + [m.BURST[0]], up=m.BASE + m.BURST[:2])
            started, stopped, waits = tick(m, full, 0)
            assert not started and stopped == {m.BURST[1]} and waits == set(m.BURST)
            assert "Runner memory" in (root / ".scale-report.json").read_text()
            m.runner_memory.budget = lambda: (limit - 3, limit)
            assert len(tick(m, case, 0)[0]) == 1
            assert not tick(m, dict(case, young=2), 0)[0]
            if hasattr(m, "capacity"):
                m.mix = lambda: (2, 0)
                assert not tick(m, case, 0)[0]
                assert "Reserving 2 GiB" in (root / ".scale-report.json").read_text()
                m.mix = lambda: (0, 4)
                assert len(tick(m, case, 0)[0]) == 1
        m.runner_memory.budget = lambda: None
        assert not tick(m, case, 0)[0]
        m.runner_memory.budget = lambda: (1, 14)
    m.os.getloadavg = lambda: (50, 1, 1)
    assert not tick(m, case, 0)[0]
    print("Queue response, step limit, memory, stall and load guards passed")


if __name__ == "__main__":
    subprocess.run = subprocess.Popen = forbidden
    with tempfile.TemporaryDirectory() as directory:
        verify(sys.argv[1], Path(directory))
