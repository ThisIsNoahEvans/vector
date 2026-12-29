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


def mix(path=PATH, now=None):
    try:
        data = json.loads(path.read_text())
        age = (time.time() if now is None else now) - data["at"]
        heavy, light = data["heavy"], data["light"]
        if (0 <= age < 90 and type(heavy) is int and type(light) is int
                and min(heavy, light) >= 0 and heavy + light <= data["queued"]):
            return heavy, light
    except (OSError, ValueError, TypeError, KeyError):
        pass
    return 0, 0


def publish(count, at, path=PATH, heavy=0, light=0):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps({"at": at, "queued": count, "heavy": heavy, "light": light}))
    temp.replace(path)


if __name__ == "__main__":
    import sys
    publish(int(sys.argv[1]), int(sys.argv[2]), heavy=int(sys.argv[3]) if len(sys.argv) > 3 else 0,
            light=int(sys.argv[4]) if len(sys.argv) > 4 else 0)
