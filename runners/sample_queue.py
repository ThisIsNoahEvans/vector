"""Bounded GitHub sampler. Only aggregate demand leaves this host."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
import re
import socket
import subprocess
import time

from workloads import classify
from ci_queue import PATH, publish

ORG = os.environ.get("VECTOR_CI_ORG", "")
HOSTS = (os.environ.get("VECTOR_CI_HOST", socket.gethostname()).lower(), os.environ.get("VECTOR_CI_PEER_LABEL", "server").lower())
COMMON = {"self-hosted", "linux", "x64", "docker"}
STATE = PATH.with_name("ci-scan.json")


def eligible(job, host):
    labels = {label.lower() for label in job["labels"]}
    return (job["status"] == "queued" and "self-hosted" in labels
            and labels <= COMMON | {host})


def api(url):
    try:
        return json.loads(subprocess.check_output(["gh", "api", url], timeout=6))
    except (subprocess.SubprocessError, ValueError):
        print("GitHub queue read failed", flush=True)
        return None


def rotate(items, offset, size):
    start = offset % max(1, len(items))
    return (items[start:] + items[:start])[:size]


def sample(state, now, fetch=api):
    # Refresh the newest projects every tick. Sweep older ones for scheduled runs and retries.
    page = 1 + (state["tick"] % 2)
    repos = fetch(f"orgs/{ORG}/repos?sort=pushed&per_page=100&page={page}")
    if repos is None:
        return None
    state[str(page)] = [r["name"] for r in repos if not r["archived"]]
    names = list(dict.fromkeys(state.get("1", []) + state.get("2", [])))
    tick = state["tick"]
    state["tick"] += 1
    active = state["active"]
    targets = list(dict.fromkeys(names[:3] + rotate(list(active), tick * 2, 2)
                                 + rotate(names[3:], tick, 1)))
    with ThreadPoolExecutor(5) as pool:
        responses = pool.map(fetch, [f"repos/{ORG}/{name}/actions/runs?per_page=20&exclude_pull_requests=true"
                                     for name in targets])
        for name, result in zip(targets, responses):
            if result is None:
                continue
            ids = [run["id"] for run in result["workflow_runs"]
                   if run["status"] in ("queued", "in_progress")]
            if ids:
                active[name] = ids
            else:
                active.pop(name, None)
        runs = [(name, run) for name, ids in active.items() for run in ids]
        batch = rotate(runs, tick * 5, 5)
        results = pool.map(fetch, [f"repos/{ORG}/{name}/actions/runs/{run}/jobs?per_page=100"
                                   for name, run in batch])
        cache = state["counts"]
        for (_, run), result in zip(batch, results):
            if result is not None:
                groups = [[classify(j) for j in result["jobs"] if eligible(j, h)] for h in HOSTS]
                cache[str(run)] = [now, [len(g) for g in groups],
                                   [g.count("heavy") for g in groups], [g.count("light") for g in groups]]
    state["counts"] = {str(run): cache[str(run)] for _, run in runs
                       if str(run) in cache and 0 <= now - cache[str(run)][0] < 60}
    def totals(index):
        return [sum(row[index][i] for row in state["counts"].values() if len(row) > index)
                for i in range(2)]
    state["heavy"], state["light"] = totals(2), totals(3)
    return totals(1)


def main():
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9-]*", ORG):
        raise SystemExit("Set VECTOR_CI_ORG to the GitHub organisation that owns these runners")
    now = int(time.time())
    try:
        state = json.loads(STATE.read_text())
    except (OSError, ValueError):
        state = {"tick": 0, "active": {}, "counts": {}}
    budget = api("rate_limit")
    if not budget or budget["rate"]["remaining"] < 500:
        print("Skipping CI sample to preserve shared API quota")
        return
    counts = sample(state, now)
    if counts is None:
        return
    publish(counts[0], now, heavy=state["heavy"][0], light=state["light"][0])
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state))
    tmp.replace(STATE)
    print(f"Eligible queued jobs on {HOSTS[0]} {counts[0]}, {HOSTS[1]} {counts[1]}", flush=True)
    if not os.environ.get("CI_QUEUE_PEER"):
        return
    subprocess.run(["ssh", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=4",
                    os.environ["CI_QUEUE_PEER"], "python3", "actions-runner/ci_queue.py",
                    str(counts[1]), str(now), str(state["heavy"][1]), str(state["light"][1])], timeout=8, check=True)


if __name__ == "__main__":
    main()
