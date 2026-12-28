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

The Triage half goes live with the normal Triage deploy. The two halves can go in either order, since each works without the other. Nothing here restarts a runner or the timer: the next tick, at most about 20 seconds later, reads the new script.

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
