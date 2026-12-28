#!/usr/bin/env python3
"""Compare two copies of the runner autoscaler under simulated loads.

    python3 -B simulate.py ORIGINAL PATCHED

Nothing real is touched: systemctl, processes, memory, disk and state are all faked, and any
attempt to run a command fails the check. Exits 1 if the patched copy breaks a rule below.
"""
import importlib.util
import io
import random
import subprocess
import sys
import tempfile
from contextlib import redirect_stdout
from pathlib import Path


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def forbidden(*args, **kwargs):
    raise AssertionError(f"tried to run {args}")


def tick(m, case, held):
    """One run of main(). Returns the runners it started and stopped."""
    up, done = set(case["up"]), {"start": [], "stop": []}

    def systemctl(verb, unit, *rest):
        name = unit.split("@")[1]
        done[verb].append(name)
        (up.add if verb == "start" else up.discard)(name)

    m.STATE.unlink(missing_ok=True)
    m.systemctl, m.active, m.busy = systemctl, up.__contains__, lambda: set(case["busy"])
    m.rollout_idle = lambda working: None
    m.mem_gb, m.stall, m.young_jobs = lambda: case["mem"], lambda: case["stall"], lambda: case["young"]
    m.disk_gb = lambda path=None: 100.0
    m.held_gb = lambda: held
    with redirect_stdout(io.StringIO()):
        m.main()
    waits = {r for r in m.BASE + m.BURST if not m.may_run(r)}
    return set(done["start"]), set(done["stop"]), waits


def main(original, patched, root):
    subprocess.run = subprocess.Popen = forbidden
    sys.path.insert(0, str(Path(patched).resolve().parent))
    old, new = load(original, "original"), load(patched, "patched")
    if not hasattr(new, "held_gb"):
        sys.exit("the second copy is not patched")
    for m in (old, new):
        m.ROOT, m.STATE = root, root / "state.json"
    for r in old.BURST:
        (root / r).mkdir()
        (root / r / ".runner").touch()
    old.os.getloadavg = lambda: (case["load"], 0, 0)
    base, burst = set(old.BASE), set(old.BURST)
    rng = random.Random(43)
    fewer = 0
    total = 2000
    for _ in range(total):
        up = base | set(rng.sample(sorted(burst), rng.randint(0, len(burst))))
        idle = rng.choice([0, 0, 1, rng.randint(0, len(up))])
        case = {"up": up, "busy": set(rng.sample(sorted(up), len(up) - idle)), "mem": rng.choice([0.0, rng.uniform(0, 31)]),
                "stall": rng.choice([0, 0, 0, 3, 50]), "young": rng.randint(0, 20), "load": rng.uniform(0, 40)}
        before = tick(old, case, 0)
        assert tick(new, case, 0.0) == before, f"changed with nothing held: {case}"
        started, stopped, waits = tick(new, case, rng.choice([0.75, 2.25, 3.75]))
        assert not stopped & (base | case["busy"]), f"stopped a base or working runner: {case}"
        assert not waits & base, f"made a base runner wait: {case}"
        assert len(started) <= len(before[0]) and stopped >= before[1] and waits >= before[2], f"holding memory added runners: {case}"
        fewer += (len(started), len(stopped), len(waits)) != tuple(map(len, before))
    print(f"ok: {total} loads, identical with nothing held, fewer burst runners in {fewer} with agents starting")
    for held in (0.0, 0.75, 2.25, 3.75):
        print(f"  13 GB available, {held} GB held: room for {idle_room(new, 13, held)} idle runners")


def idle_room(m, mem, held):
    m.held_gb = lambda: held
    return m.idle_allowed(mem, 0, 0)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as folder:
        main(*sys.argv[1:3], Path(folder))
