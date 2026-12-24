# Issue triage

A local web page for deciding what happens to open GitHub issues across every T3 project.

- Reads open issues for each T3 project with a GitHub remote, every ten minutes.
- Sorts new or changed issues with Claude Sonnet (`lib/classify.js`): type, how far an agent can get, plain summary, suggestion, difficulty and risks. Calls go through the account's own `ANTHROPIC_BASE_URL`, so Veil still applies.
- After the ten-second undo window, Triage starts approved work as space opens up. Gemini Neon Orchestrator supervises each worker, resolves blockers, coordinates merge and deployment slots per repository, verifies outcomes and writes the rundown. It reports through `bin/triage`. The server starts a replacement, up to four supervisors in all, if it dies.
- In orchestrator mode, explicit GitHub issue references in titles, bodies and synced comments group approved unfinished jobs in the same run. One worker gets all their briefs and opens one PR per repository. Later approvals can join an existing worker. Conflicting machine or model choices hold the group for coordination.
- Settings can switch to one unsupervised thread per issue instead.
- Approval covers build, merge and deploy; the exact brief is in `lib/prompt.js`.
- The model comes from the `model-routing-guide` skill. Its `score.py` ranks the live accounts using its `models.json`, so edit that file to change the routing. Models it bans cannot be suggested, picked or registered.
- The approval card checks suggestions about every 30 seconds while visible. The time beside Live shows the last calculation using the server’s latest readings. Recalculate asks the server to refresh machine details first. Manual choices and notes survive both kinds of update. Use the suggestions returns to automatic routing.
- The machine is picked from your linked T3 environments (`rankMachines` in `lib/machines.js`): it must answer, have the project and have a signed-in account, and must match the required OS. Triage checks repository metadata, root project files, issue labels, title and classification. Apple app work waits for macOS and Windows app work waits for Windows, even with a manual pick. Among compatible machines with room, labels ending in MacBook Pro (2) or MacBook Pro 2 rank last because that laptop is intermittently available. Triage sends each new issue to the machine with the fewest active approved issues, counting places reserved earlier in the same batch. Load and always-on status break ties. Machine and model can both be changed, and anything left on its suggestion is decided again when the thread starts.
- Priority, in the menu bar, puts accounts in an order of your own by dragging. Those above the line are used first, each until it runs out or until the reset you choose. It only reorders what the routing guide already allows, so bans, minimum tiers and spent limits still apply. Queued work with an automatic model follows it, and a machine with room that has the account is preferred. It does not choose the account that runs the orchestrator.
- Choosing a machine pins the worker to it even when the model stays automatic. Triage launches pinned groups directly, waits if the machine is unavailable and checks the thread and project on that machine before reporting it as running. The orchestrator supervises these workers too. If confirmation fails, check T3 before retrying to avoid duplicate work.
- Other machines need a one-time "Connect to T3" in Settings. The access is kept in `data/t3-access.json` and can be revoked in T3 under Authorized clients. Without it, only work compatible with this PC can start.
- Close, comment and reopen act on GitHub straight away. "Later" is stored only here.
- In one-thread mode, threads that stop early are reminded up to three times, then listed under "Needs you".

Each machine takes as many agents as its free memory, processor and disk allow (`capacity` in `lib/machines.js`), a few at a time so each batch shows in the readings before the next. Settings holds the total, per-project and optional per-machine limits.

## Supervised launches

Triage reserves places in order and sends up to four launch requests concurrently. A busy Neon can keep supervising while workers start. Launches wait if the supervisor is missing, stopped or waiting for an answer. If a launch cannot be confirmed, check T3 before retrying. A timeout can leave a live worker.

Approval notices accumulate in the run. Neon can read changes while busy and gets a single summary when free. The service checks worker status every minute and wakes Neon periodically even without a change. A closed GitHub issue with a running worker stays under supervision until Neon verifies the outcome and records it with `bin/triage done JOB`.

New runs use automatic launches. A run already active during the upgrade retains its old launcher. Before switching it over, have Neon stop launching and register all outstanding starts. Resolve any uncertain launches and then run `bin/triage handover THREAD_ID` with the active supervisor's thread ID. Check `bin/triage list` for `"launcher": "triage"`. Neon still handles explicit `joinThread` additions and recovery.

## Grok bot

Questions and the final rundown are posted to `GROK_WEBHOOK`, with the token from `~/.devbotbearer`. Anything that fails to send is retried.

Replies come back through MCP at `/mcp` (tools `waiting`, `progress`, `answer`) or `POST /hooks/answer` with `{"job": 1, "message": "..."}`. Both need `Authorization: Bearer <key>`, using the key in `data/grok-key`. That key can read and answer, but not approve or close issues or change settings. An answer does reach an agent with full access, so keep the key private.

## Run

    cp systemd/issue-triage.service ~/.config/systemd/user/
    systemctl --user daemon-reload && systemctl --user enable --now issue-triage
    npm test

Open http://127.0.0.1:4190 on this PC. Machines on the LAN need the key in `data/access-key`. The LAN address is plain HTTP and is set by `HOSTS` in the unit file.

`PROXIES` lists machines, such as a Cloudflare tunnel host, that may forward a public hostname. Their visitors need no key, so the proxy must do its own sign-in: anyone it lets through can approve issues. `/mcp` and `/hooks/answer` always need the Grok key.

State is in `data/triage.sqlite`. `NO_BACKGROUND=1` with another `DATA_DIR` and `PORT` runs a copy that never syncs or starts threads.

## Neon’s worker board

`bin/triage board` shows unfinished workers by repository. A shared worker appears once with all its job numbers. Each row includes its T3 address, the latest status, supervisor notes and PRs (repository, number, state and whether watched). A settled thread whose job is unfinished stays visible for verification or recovery.

Workers request the merge slot in their own final status line. They do not need to send a separate message. The monitor reads changed turns and batches updates for Neon. Neon checks the current evidence before granting a slot, records the grant with `note`, verifies deployment before releasing it and processes unrelated repositories in parallel. Only Neon can grant the next slot. A report alone never marks a job done.
