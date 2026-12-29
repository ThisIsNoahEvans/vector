"""Bounded GitHub sampler. Only aggregate demand leaves this host."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
import subprocess
import time

from ci_queue import PATH, publish

ORG = "DevonportHighSchoolForBoys"
HOSTS = ("ubuntu-pc", "server")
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
    targets = list(dict.fromkeys(names[:5] + rotate(list(active), tick * 3, 3)
                                 + rotate(names[5:], tick * 2, 2)))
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
        batch = rotate(runs, tick * 8, 8)
        results = pool.map(fetch, [f"repos/{ORG}/{name}/actions/runs/{run}/jobs?per_page=100"
                                   for name, run in batch])
        cache = state["counts"]
        for (_, run), result in zip(batch, results):
            if result is not None:
                cache[str(run)] = [now, [sum(eligible(j, h) for j in result["jobs"]) for h in HOSTS]]
    state["counts"] = {str(run): cache[str(run)] for _, run in runs
                       if str(run) in cache and 0 <= now - cache[str(run)][0] < 60}
    return [sum(counts[i] for _, counts in state["counts"].values()) for i in range(2)]


def main():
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
    publish(counts[0], now)
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state))
    tmp.replace(STATE)
    print(f"Queued self-hosted jobs eligible on Ubuntu PC {counts[0]}, server {counts[1]}", flush=True)
    subprocess.run(["ssh", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=4",
                    os.environ["CI_QUEUE_PEER"], "python3", "actions-runner/ci_queue.py",
                    str(counts[1]), str(now)], timeout=8, check=True)


if __name__ == "__main__":
    main()
