"""Hints for listener capacity. GitHub still chooses the next eligible job."""
import re

HEAVY = re.compile(r"\b(e2e|end[ -]to[ -]end|browser|playwright|cypress|chromium|firefox|webkit|emulator)\b", re.I)
LIGHT = re.compile(r"\b(secrets?|gitleaks|zizmor|osv-scanner|dependency review|actionlint|workflows?)\b", re.I)


def classify(job):
    name = (job.get("name") or "").replace("_", " ")
    if HEAVY.search(name):
        return "heavy"
    return "light" if LIGHT.search(name) else "standard"


def capacity(slots, heavy):
    """Reserve two baseline slots for each possible heavy assignment, heaviest first."""
    if slots <= 2 * heavy:
        return int(slots // 2)
    return slots - heavy
