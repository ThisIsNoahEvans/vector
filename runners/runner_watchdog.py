"""Restart a single-job runner only after GitHub confirms its exact job ended."""
import datetime
import json
import os
from pathlib import Path
import re
import subprocess
import time

ROOT = Path(__file__).resolve().parent
GRACE = 300
ORG = os.environ.get("VECTOR_CI_ORG", "")
PREFIX = os.environ.get("VECTOR_RUNNER_PREFIX", "runner-")
if not re.fullmatch(r"[a-zA-Z0-9_-]+", PREFIX):
    raise ValueError("Invalid VECTOR_RUNNER_PREFIX")


def identity(stream):
    # Read only the structured initial message, never search untrusted step output.
    text = stream.read(4 * 1024 * 1024).decode(errors="replace")
    message = text.split("INFO Worker] Job message:", 1)[1].lstrip()
    context = json.JSONDecoder().raw_decode(message)[0]["contextData"]
    github = {x["k"]: x["v"] for x in context["github"]["d"]}
    job = {x["k"]: x["v"] for x in context["job"]["d"]}
    repo = github["repository"]
    check = job["check_run_id"]
    if not ORG or not re.fullmatch(re.escape(ORG) + r"/[A-Za-z0-9_-][\w.-]*", repo):
        raise ValueError("unexpected repository")
    if not 0 < check < 2**53 or check != int(check):
        raise ValueError("invalid job id")
    return repo, int(github["run_id"]), int(github["run_attempt"]), int(check)


def finished(job, key, config, now):
    _, run, attempt, check = key
    if not (job.get("status") == "completed" and job.get("conclusion")
            and job.get("id") == check and job.get("run_id") == run
            and job.get("run_attempt") == attempt and job.get("runner_id") == config["agentId"]
            and job.get("runner_name") == config["agentName"]):
        return False
    ended = datetime.datetime.fromisoformat(job["completed_at"].replace("Z", "+00:00"))
    return ended.tzinfo is not None and now - ended.timestamp() >= GRACE


def worker(proc):
    exe = Path(os.readlink(proc / "exe"))
    name = exe.parent.parent.name
    if not re.fullmatch(re.escape(PREFIX) + "[0-9]+", name) or exe != (ROOT / name / "bin/Runner.Worker").resolve():
        return None
    if not (proc / "cgroup").read_text().strip().endswith(f"/gh-runner@{name}.service"):
        return None
    born = int((proc / "stat").read_text().rsplit(")", 1)[1].split()[19])
    return name, born


def check(proc, token, fetch, restart):
    name, born = token
    if float(Path("/proc/uptime").read_text().split()[0]) - born / os.sysconf("SC_CLK_TCK") < GRACE:
        return
    folder = ROOT / name
    config = json.loads((folder / ".runner").read_text(encoding="utf-8-sig"))
    # Use the worker's open log, never the newest file from an earlier assignment.
    logs = []
    for fd in (proc / "fd").iterdir():
        try:
            path = Path(os.readlink(fd))
        except FileNotFoundError:
            continue
        if path.parent == folder / "_diag" and path.match("Worker_*.log"):
            logs.append(fd)
    if len(logs) != 1:
        print(f"{name}: no unique open worker log, skipping")
        return
    with logs[0].open("rb") as stream:
        key = identity(stream)
    job = fetch(key[0], key[3])
    if finished(job, key, config, time.time()) and worker(proc) == token:
        restart(name)
        print(f"{name}: requested restart for completed GitHub job {key[3]}")


def github(repo, check_id):
    return json.loads(subprocess.check_output(
        ["gh", "api", f"repos/{repo}/actions/jobs/{check_id}"], timeout=8))


def restart(name):
    subprocess.run(["systemctl", "--user", "--no-block", "try-restart", f"gh-runner@{name}.service"],
                   check=True, timeout=10)


def main():
    for proc in Path("/proc").glob("[0-9]*"):
        try:
            if (proc / "comm").read_text().strip() != "Runner.Worker":
                continue
            token = worker(proc)
            if token:
                check(proc, token, github, restart)
        except (FileNotFoundError, ProcessLookupError):
            continue
        except (OSError, ValueError, TypeError, IndexError, KeyError, AttributeError,
                OverflowError, subprocess.SubprocessError) as error:
            print(f"Worker {proc.name}: could not verify job ({type(error).__name__}), skipping")


if __name__ == "__main__":
    main()
