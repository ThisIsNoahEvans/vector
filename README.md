# Issue triage

A local web page for deciding what happens to open GitHub issues across every T3 project.

- Reads open issues for each T3 project with a GitHub remote, every ten minutes.
- Sorts new or changed issues with Claude Sonnet (`lib/classify.js`): type, how far an agent can get, plain summary, suggestion, difficulty and risks. Calls go through the account's own `ANTHROPIC_BASE_URL`, so Veil still applies.
- Approve starts a T3 thread in a new worktree. Approval covers build, merge and deploy; the exact brief is in `lib/prompt.js`.
- The model comes from the `model-routing-guide` skill. The tier table is read from its `SKILL.md` and scored by its `score.py`, so edit the guide to change the routing.
- The machine is picked from your linked T3 environments (`rankMachines` in `lib/machines.js`): it must answer, have the project and have a signed-in account, then always-on, lightly loaded machines win. Machine and model can both be changed, and anything left on its suggestion is decided again when the thread starts.
- Other machines need a one-time "Connect to T3" in Settings. The access is kept in `data/t3-access.json` and can be revoked in T3 under Authorized clients. Without it, everything runs on this PC.
- Close, comment and reopen act on GitHub straight away. "Later" is stored only here.
- Threads that stop early are reminded up to three times, then listed under "Needs you".

## Run

    cp systemd/issue-triage.service ~/.config/systemd/user/
    systemctl --user daemon-reload && systemctl --user enable --now issue-triage
    npm test

Open http://127.0.0.1:4190 on this PC. Other machines need the key in `data/access-key`. The LAN address is plain HTTP and is set by `HOSTS` in the unit file.

`PROXIES` lists machines, such as a Cloudflare tunnel host, that may forward a public hostname. Their visitors still need the key.

State is in `data/triage.sqlite`. `NO_BACKGROUND=1` with another `DATA_DIR` and `PORT` runs a copy that never syncs or starts threads.
