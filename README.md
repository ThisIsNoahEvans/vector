# Issue triage

A local web page for deciding what happens to open GitHub issues across every T3 project.

- Reads open issues for each T3 project with a GitHub remote, every ten minutes.
- Sorts new or changed issues with Claude Sonnet (`lib/classify.js`): type, how far an agent can get, plain summary, suggestion, difficulty and risks. Calls go through the account's own `ANTHROPIC_BASE_URL`, so Veil still applies.
- Approve starts a T3 thread in a new worktree. Approval covers build, merge and deploy; the exact brief is in `lib/prompt.js`.
- The model comes from the `model-routing-guide` skill. The tier table is read from its `SKILL.md` and scored by its `score.py`, so edit the guide to change the routing.
- Close, comment and reopen act on GitHub straight away. "Later" is stored only here.
- Threads that stop early are reminded up to three times, then listed under "Needs you".

## Run

    cp systemd/issue-triage.service ~/.config/systemd/user/
    systemctl --user daemon-reload && systemctl --user enable --now issue-triage
    npm test

Open http://127.0.0.1:4190 on this PC. Other machines need the key in `data/access-key`. The LAN address is plain HTTP and is set by `HOSTS` in the unit file.

State is in `data/triage.sqlite`. `NO_BACKGROUND=1` with another `DATA_DIR` and `PORT` runs a copy that never syncs or starts threads.
