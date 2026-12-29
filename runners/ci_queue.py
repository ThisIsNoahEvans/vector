"""Shared, short-lived demand for the two self-hosted Linux pools."""
import json
import os
import time
from pathlib import Path

PATH = Path(f"/run/user/{os.getuid()}/issue-triage/ci-queue.json")


def queued(path=PATH, now=None):
    try:
        sample = json.loads(path.read_text())
        age = (time.time() if now is None else now) - sample["at"]
        count = sample["queued"]
        if 0 <= age < 90 and type(count) is int and count > 0:
            return count
    except (OSError, ValueError, TypeError, KeyError):
        pass
    return 0


def publish(count, at, path=PATH):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps({"at": at, "queued": count}))
    temp.replace(path)


if __name__ == "__main__":
    import sys
    publish(int(sys.argv[1]), int(sys.argv[2]))
