"""Memory to hold back for agents Issue Triage has just started on this PC.

Imported by the runner autoscaler (see README.md here). New agents take minutes to reach their
full size, so MemAvailable still counts memory they are about to use.

held_gb() never raises, is never negative and never exceeds MAX_GB. A missing, old or damaged
file holds nothing, which is how the autoscaler behaved before this existed.
"""
import json
import os
import time

PATH = f"/run/user/{os.getuid()}/issue-triage/launches.json"  # written by lib/runners.js
AGENT_GB = 0.75   # the figure Triage plans with (AGENT_GB in lib/machines.js)
YOUNG_S = 300     # launches older than this already show in MemAvailable
SKEW_S = 5        # a launch may look this far in the future, no more
MAX_GB = 3.75     # five agents, the most Triage starts here in that time
MAX_BYTES = 65536


def held_gb(path=PATH, now=None):
    try:
        with open(path, "rb") as f:
            launches = json.loads(f.read(MAX_BYTES))["launches"]
        now = time.time() if now is None else now
        young = sum(1 for at in launches
                    if type(at) in (int, float) and -SKEW_S <= now - at / 1000 < YOUNG_S)
        return min(young * AGENT_GB, MAX_GB)
    except Exception:
        return 0.0
