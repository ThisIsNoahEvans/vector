# Sharing memory with the CI runners

Triage and the GitHub Actions runners on the same PC both plan from `MemAvailable`, which still counts memory that something just started is about to use. Each side now holds some back for the other's recent starts.

| | Holds back | Reads it from | When it cannot be read |
|---|---|---|---|
| Triage (`capacity` in `lib/machines.js`) | 0.75 GB for each CI job under 3 minutes old, at most 6 GB | `/proc`, at each machine refresh | 0, as before |
| Autoscaler (`triage_hold.py`) | 0.75 GB for each agent launched here under 5 minutes ago, at most 3.75 GB | `/run/user/UID/issue-triage/launches.json` | 0, as before |

- Neither side has priority over the other. The first to start gets the memory, and the other sees it straight away.
- Only burst runners give way. They may be started less, wait between jobs, or be stopped while idle. The always-on runners never wait, and a runner with a job is never chosen to stop.
- The launch file holds times and nothing else. Triage writes it when launches change. Each entry runs out by its own age, so if Triage stops, its hold ends within five minutes.
- A copy run with `NO_BACKGROUND=1` never writes the file.

The autoscaler itself is specific to that PC and stays there, outside this repo. `autoscale.patch` is the whole change to it: one guarded import and one subtraction. If `triage_hold.py` is missing or broken, the script behaves as it did before.

## Deploy on the runner PC

The Triage half goes live with the normal Triage deploy. The two halves can go in either order, since each works without the other. Nothing here restarts a runner or the timer: the next tick, at most about 10 seconds later, reads the new script.

The patch was made against the installed `autoscale.py` with SHA-256 `02cac89609802dc9ec1cc34368470bfcc93eac4fb41bd375b575567526864425`. If the hash differs, read what changed before going on.

    cd ~/dev/triage/runners
    live=~/actions-runner
    sha256sum $live/autoscale.py
    backup=$live/_backup-$(date +%Y%m%d-%H%M%S)-triage-hold
    mkdir $backup && command cp -p $live/autoscale.py $backup/

    # Build and check a copy. Stop here if anything fails. `command` skips shell aliases that ask first.
    new=$(mktemp -d)
    command cp -p $live/autoscale.py triage_hold.py $new/
    patch --fuzz=0 $new/autoscale.py autoscale.patch && python3 -B simulate.py $backup/autoscale.py $new/autoscale.py

    # Put the module in first, then swap the script in one step.
    command cp $new/triage_hold.py $live/triage_hold.py
    command cp -p $new/autoscale.py $live/autoscale.py.new && command mv -f $live/autoscale.py.new $live/autoscale.py

`simulate.py` fakes every system call. It fails if the patched copy decides anything differently with nothing held, stops an always-on or working runner, makes an always-on runner wait, or starts more runners than before.

Then check two ticks, and what is held now:

    journalctl --user -u gh-runner-autoscale -n 20 --no-pager
    python3 -B -c "import sys; sys.path.insert(0, '$live'); from triage_hold import held_gb; print(held_gb())"

## Roll back

    command cp -p $backup/autoscale.py $live/autoscale.py.new && command mv -f $live/autoscale.py.new $live/autoscale.py

`triage_hold.py` can stay, as nothing else uses it. To drop the hold without touching the script, delete `launches.json`; Triage writes it again at its next launch.

## Give queued CI first use of available space

This optional integration uses a GitHub organisation and one or two Linux hosts. Set `VECTOR_CI_ORG` to the organisation login for the sampler, history and watchdog. The watchdog ignores jobs outside that organisation. Set `VECTOR_RUNNER_PREFIX` to the local directory prefix before the runner number (default `runner-`). The queue sampler reads `VECTOR_CI_HOST` (default local hostname) and `VECTOR_CI_PEER_LABEL` (default `server`). Leave `CI_QUEUE_PEER` empty to skip remote delivery. Supply the settings in the service environment on each machine. Adjust the sample patch context to your runner names before applying it.


On the hub the ci-queue timer samples GitHub every 15 seconds. The local app checks the count at dispatch. The server receives only its own eligible count, workload counts and timestamp over SSH. Neither machine stops running agents or drops the memory reserved for recent starts. Each autoscaler keeps idle runners while demand exists and can start its usual maximum step when demand exceeds idle capacity, subject to all existing resource limits.

This is a lower bound. The sampler refreshes the first two pages of repositories alternately, checks the three most recently pushed repositories, revisits active projects and rotates through older ones. It reads up to 20 runs per repository and the first 100 jobs of up to five active runs per tick. Scheduled jobs and large bursts can take longer to appear. Both hosts can count the same shared job. The sampler uses at most 12 core requests per tick and skips sampling below 500 remaining. Cached job counts expire after 60 seconds. Both consumers ignore samples aged 90 seconds or more, reverting to local decisions.

Run `python3 -B runners/test_queue.py` and `npm test`. On each runner host back up autoscale.py, apply `patch --fuzz=0 -o candidate.py autoscale.py < queue.patch` once, and run `python3 -B check_queue.py candidate.py` with simulate.py and ci_queue.py alongside the check script. Install ci_queue.py beside autoscale.py and atomically replace autoscale.py with the tested copy. Keep the original mode. No runner restart is needed.

On the hub set CI_QUEUE_PEER in ~/.config/issue-triage/ci-queue to the trusted SSH target used for the server. Install both ci-queue units from systemd/ under ~/.config/systemd/user/, reload the user daemon and enable --now ci-queue.timer. Verify the counts in the service journal and the age of /run/user/$UID/issue-triage/ci-queue.json on both hosts. To roll back, disable --now the timer and restore the backed-up autoscalers. Triage resumes its normal policy when the last sample expires.

## Recover stranded jobs and limit the whole runner slice

Both Linux hosts run gh-runner-watchdog.timer every two minutes. After five minutes of worker uptime it reads the initial job message from that worker’s open diagnostic log. It checks the GitHub Actions job ID, run, attempt, runner ID and runner name. A completed job with a conclusion must be at least five minutes past completion. It rechecks the original worker PID, executable, service and start time before asking systemd to restart that single service. Missing evidence, API errors and ambiguous logs leave workers alone. No duration alone ends a job. Processes left behind without a worker need separate investigation.

The memory patch uses the lower finite value of memory.high and memory.max for the whole runner slice. It subtracts memory.current, the existing young-job allowance and room for idle listeners before adding burst runners. It also checks admission between jobs. Missing readings pause new burst starts. The base pool and running jobs remain protected. This cannot account for Docker workloads outside the runner slice or predict a job that grows beyond its allowance.

Run `python3 -B -m unittest discover -s runners`. On each host back up the installed dashboard-reporting autoscaler, apply memory.patch with `patch --fuzz=0 -o candidate.py autoscale.py < memory.patch`, and put runner_memory.py alongside the candidate. Run `python3 -B check_queue.py candidate.py` with simulate.py and runner_memory.py on the Python path. Install runner_memory.py first, then atomically replace autoscale.py preserving its mode. Install runner_watchdog.py next to it and the two gh-runner-watchdog units in the user systemd directory. The runner account needs gh access to read Actions jobs in the organisation. Reload the user daemon, enable --now gh-runner-watchdog.timer and inspect both service journals. To roll back, disable --now the watchdog timer and atomically restore the previous autoscaler.

## Workload estimates and CI history

The sampler recognises browser and E2E jobs by name. The scaler reserves two 1 GiB slots for each eligible heavy job, heaviest first, and one for each other potential assignment. Recognised lightweight scans share the standard floor. GitHub chooses the actual assignment. This is admission control, not a scheduling guarantee. The existing pressure, disk, load and per-cycle step limits still apply. The autoscaler now checks every 10 seconds.

Each host samples its runner slice once a minute. CPU is measured in cores averaged between samples, memory in GiB and load as the host one-minute load average. SQLite retains seven days of measurements and completed job timings locally. The dashboard gets aggregates for seven rolling 24-hour periods, plus a breakdown of the latest day by workload. Creation to start includes any dependency delays. Failed and cancelled jobs with valid timestamps are included. The initial scan covers worker logs modified in the last day. Missing logs, API delays and limited access can leave gaps. At most four jobs are fetched per minute per host, with timing requests paused below 800 remaining core requests.

Deploy from main after the memory patch. On both hosts back up autoscale.py, ci_queue.py and the autoscale timer. Apply workload.patch to a candidate and verify it with check_queue.py alongside the updated ci_queue.py and workloads.py. Install the modules before replacing the scaler. Install ci_history.py alongside runner_watchdog.py and runner_memory.py. Install the autoscale timer and both history units in the user systemd directory. On the hub update ci-queue.timer too. Reload the user daemon, restart the changed timers, enable --now gh-runner-history.timer and check .ci-history.json on each host. To revert, disable the history timer, restore the previous scripts and timers, reload and restart the timers. The database is independent of scaling.
