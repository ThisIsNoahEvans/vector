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
    m.queued = lambda: 0
    assert not tick(m, case, 0)[0]
    m.queued = lambda: 10
    assert len(tick(m, case, 0)[0]) == m.MAX_SCALE_UP_STEP
    assert not tick(m, dict(case, mem=6), 0)[0]
    assert not tick(m, dict(case, stall=15), 0)[0]
    m.os.getloadavg = lambda: (50, 1, 1)
    assert not tick(m, case, 0)[0]
    print("Queue response, step limit, memory, stall and load guards passed")


if __name__ == "__main__":
    subprocess.run = subprocess.Popen = forbidden
    with tempfile.TemporaryDirectory() as directory:
        verify(sys.argv[1], Path(directory))
