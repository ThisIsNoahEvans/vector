"""Per-host CI measurements. Raw job names and worker logs never enter the report."""
import datetime
import json
import math
import os
from pathlib import Path
import sqlite3
import subprocess
import time

import runner_memory
from runner_watchdog import identity, github, PREFIX
from workloads import classify

ROOT = Path(__file__).resolve().parent
DAY = 86400


def setup(db):
    db.executescript("""
        CREATE TABLE IF NOT EXISTS jobs (
            id INTEGER PRIMARY KEY, ended INTEGER, kind TEXT, wait INTEGER, duration INTEGER);
        CREATE TABLE IF NOT EXISTS samples (
            at INTEGER PRIMARY KEY, cores REAL, memory REAL, load REAL, cpu_us INTEGER);
        CREATE TABLE IF NOT EXISTS logs (
            path TEXT PRIMARY KEY, at INTEGER, job INTEGER, repo TEXT, retry INTEGER);
    """)


def timestamp(value):
    return int(datetime.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp())


def record(db, job, agents):
    if job.get("status") != "completed" or job.get("runner_name") not in agents:
        return False
    created, start, end = (timestamp(job[k]) for k in ("created_at", "started_at", "completed_at"))
    if not 0 < created <= start <= end:
        return False
    db.execute("INSERT OR IGNORE INTO jobs VALUES (?,?,?,?,?)",
               (job["id"], end, classify(job), start - created, end - start))
    return True


def discover(db, now):
    # Bound initial backfill to one day. Parse each worker header once, newest first.
    known = {row[0] for row in db.execute("SELECT path FROM logs")}
    files = sorted(ROOT.glob(PREFIX + "*/_diag/Worker_*.log"), key=lambda f: f.name, reverse=True)
    remaining = 40
    for f in files:
        if remaining == 0:
            break
        if str(f) in known:
            continue
        try:
            at = int(f.stat().st_mtime)
            if at < now - DAY or at > now - 15:
                continue
            remaining -= 1
            with f.open("rb") as stream:
                repo, _, _, check = identity(stream)
        except (ValueError, IndexError, KeyError, TypeError, OSError, AttributeError):
            continue
        db.execute("INSERT OR IGNORE INTO logs VALUES (?,?,?,?,0)", (str(f), at, check, repo))


def collect(db, now, agents, fetch=github):
    pending = db.execute("""SELECT job,repo FROM logs WHERE retry<=? AND job NOT IN
        (SELECT id FROM jobs) ORDER BY at DESC LIMIT 4""", (now,)).fetchall()
    if not pending:
        return
    try:
        rate = json.loads(subprocess.check_output(["gh", "api", "rate_limit"], timeout=5))
        if rate["rate"]["remaining"] < 800:
            return
    except (KeyError, ValueError, subprocess.SubprocessError, OSError):
        return
    for check, repo in pending:
        db.execute("UPDATE logs SET retry=? WHERE job=?", (now + 300, check))
        try:
            job = fetch(repo, check)
            if job["id"] == check:
                record(db, job, agents)
        except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError):
            print("Job timing unavailable, will retry")


def measure(db, now):
    sample = runner_memory.budget()
    if sample is None:
        return
    stat = dict(line.split() for line in (runner_memory.SLICE / "cpu.stat").read_text().splitlines())
    cpu = int(stat["usage_usec"])
    old = db.execute("SELECT at,cpu_us FROM samples ORDER BY at DESC LIMIT 1").fetchone()
    cores = None
    if old and 0 < now - old[0] <= 180 and cpu >= old[1]:
        cores = (cpu - old[1]) / (now - old[0]) / 1e6
    db.execute("INSERT OR REPLACE INTO samples VALUES (?,?,?,?,?)",
               (now, cores, sample[0], os.getloadavg()[0], cpu))


def summary(db, now):
    def window(start, end, kind=None):
        rows = db.execute("""SELECT wait,duration FROM jobs WHERE ended>? AND ended<=?
                           AND (? IS NULL OR kind=?)""", (start, end, kind, kind)).fetchall()
        def percentile(index, p):
            if rows:
                return sorted(row[index] for row in rows)[math.ceil(len(rows) * p) - 1]
        return dict(jobs=len(rows), wait=percentile(0, .95), duration=percentile(1, .5))

    def resources(start, end):
        n, cores, memory, load = db.execute("""SELECT count(*),max(cores),max(memory),max(load)
            FROM samples WHERE at>? AND at<=?""", (start, end)).fetchone()
        return dict(samples=n, cores=cores, memory=memory, load=load)

    days = []
    for n in range(7):
        end = now - n * DAY
        days.append({**window(end - DAY, end), **resources(end - DAY, end)})
    return dict(at=now, days=days,
                classes={kind: window(now - DAY, now, kind) for kind in ("heavy", "standard", "light")},
                pending=db.execute("SELECT count(*) FROM logs WHERE job NOT IN (SELECT id FROM jobs)").fetchone()[0])


def main():
    now = int(time.time())
    agents = {json.loads(f.read_text(encoding="utf-8-sig"))["agentName"] for f in ROOT.glob(PREFIX + "*/.runner")}
    with sqlite3.connect(ROOT / ".ci-history.sqlite") as db:
        setup(db)
        for table, col, retention in [("jobs", "ended", 7), ("samples", "at", 7), ("logs", "at", 2)]:
            db.execute(f"DELETE FROM {table} WHERE {col} < ?", (now - DAY * retention,))
        measure(db, now)
        discover(db, now)
        collect(db, now, agents)
        report = summary(db, now)
    temp = ROOT / ".ci-history.tmp"
    temp.write_text(json.dumps(report))
    temp.replace(ROOT / ".ci-history.json")


if __name__ == "__main__":
    main()
