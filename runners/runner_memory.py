"""Read the combined runner budget, including every base and burst service."""
import os
from pathlib import Path

UID = os.getuid()
SLICE = (Path(f"/sys/fs/cgroup/user.slice/user-{UID}.slice/user@{UID}.service/app.slice")
         / r"app-gh\x2drunner.slice")
GIB = 1024 ** 3


def budget(folder=SLICE):
    """Return current and tightest finite limit in GiB. Missing data blocks burst starts."""
    try:
        current = int((folder / "memory.current").read_text())
        limits = [(folder / f"memory.{item}").read_text().strip() for item in ("high", "max")]
        cap = min((int(v) for v in limits if v != "max"), default=float("inf"))
        if current >= 0 and cap >= 0:
            return current / GIB, cap / GIB
    except (OSError, ValueError):
        pass
    return None


def slots(sample, young_reserve, job_gb):
    if sample is None:
        return 0
    used, cap = sample
    if cap == float("inf"):
        return cap
    return max(0, int((cap - used - young_reserve) / job_gb))
