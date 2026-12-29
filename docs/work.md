# Issue triage

A local web page for deciding what happens to open GitHub issues across every T3 project.

- Reads open issues for each T3 project with a GitHub remote, every ten minutes.
- Sorts new or changed issues with Claude Sonnet (`lib/classify.js`): type, how far an agent can get, plain summary, suggestion, difficulty and risks. Calls go through the account's own `ANTHROPIC_BASE_URL`, so Veil still applies. Changes to labels, the three most recent comments and linked pull request titles also trigger sorting. Upgrading keeps existing classifications until the next relevant change. An issue an agent is already working on is not sorted again until its job is withdrawn.
- After the ten-second undo window, Triage starts approved work as space opens up. Gemini Neon Orchestrator supervises each worker, resolves blockers, coordinates merge and deployment slots per repository, verifies outcomes and writes the rundown. It reports through `bin/triage`. The server starts a replacement, up to four supervisors in all, if it dies.
- In orchestrator mode, explicit GitHub issue references in titles, bodies and synced comments group approved unfinished jobs in the same run. One worker gets all their briefs and opens one PR per repository. Later approvals can join an existing worker. Conflicting machine or model choices hold the group for coordination.
- Settings can switch to one unsupervised thread per issue instead.
- Approval covers build, merge and deploy; the exact brief is in `lib/prompt.js`. It also asks workers to share the machine: targeted checks while iterating, the full checks once before pushing, and nothing left running.
- The model comes from the `model-routing-guide` skill. Its `score.py` ranks the live accounts using its `models.json`, so edit that file to change the routing. Models it bans cannot be suggested, picked or registered. Triage skips usage lookups for accounts with usage access denied. It ignores undated readings and caches live Codex readings separately by home and account.
- The approval card checks suggestions about every 30 seconds while visible. The time beside Live shows the last calculation using the server’s latest readings. Recalculate asks the server to refresh machine details first. Manual choices and notes survive both kinds of update. Use the suggestions returns to automatic routing.
- The machine is picked from your linked T3 environments (`rankMachines` in `lib/machines.js`): it must answer, have the project and have a signed-in account, and must match the required OS. Triage checks repository metadata, root project files, issue labels, title and classification. Apple app work waits for macOS and Windows app work waits for Windows, even with a manual pick. Among compatible machines with room, labels ending in MacBook Pro (2) or MacBook Pro 2 rank last because that laptop is intermittently available. Triage sends each new issue to the machine with the fewest active approved issues, counting places reserved earlier in the same batch. Load and always-on status break ties. Machine and model can both be changed, and anything left on its suggestion is decided again when the thread starts.
- Priority, in the menu bar, puts accounts in an order of your own by dragging. Those above the line are used first, each until it runs out or until the reset you choose. It only reorders what the routing guide already allows, so bans, minimum tiers and spent limits still apply. Queued work with an automatic model follows it, and a machine with room that has the account is preferred. It does not choose the account that runs the orchestrator.
- Choosing a machine pins the worker to it even when the model stays automatic. Triage launches pinned groups directly, waits if the machine is unavailable and checks the thread and project on that machine before reporting it as running. The orchestrator supervises these workers too. If confirmation fails, check T3 before retrying to avoid duplicate work.
- Other machines need a one-time "Connect to T3" in Settings. The access is kept in `data/t3-access.json` and can be revoked in T3 under Authorized clients. Without it, only work compatible with this PC can start.
- A checkout's `origin` remote is remembered until its git config, or yours, changes (`lib/remotes.js`). A config that uses `include` is read every time.
- Close, comment and reopen act on GitHub straight away. "Later" is stored only here. On a phone, tick issues and tap **Approve, put off or close** to review them together. **Back to list** keeps your selection.
- In one-thread mode, threads that stop early are reminded up to three times, then listed under "Needs you". Automatic reminders require **Connect to T3** in Settings so they can be queued as separate turns. With only the CLI or a lost connection, Triage leaves the reminder uncounted and retries on later checks while the worker remains idle. You can still reply directly to a local worker.

Each machine takes as many agents as its free memory, processor and disk allow (`capacity` in `lib/machines.js`), a few at a time so each batch shows in the readings before the next. On this PC it also reads swap and memory stalls from the kernel. With under 10% of swap left it starts one agent at a time and keeps twice as much memory free. While tasks are stalled on memory it starts none. It also holds 0.75 GB, up to 6 GB in all, for each GitHub Actions job that started here in the last three minutes, and tells the runner autoscaler about its own recent launches (see [runners](runners/README.md)). Settings holds the total, per-project and optional per-machine limits.

## Supervised launches

Triage reserves places in order and sends up to four launch requests concurrently. A busy Neon can keep supervising while workers start. Launches wait if the supervisor is missing, stopped or waiting for an answer. If a launch cannot be confirmed, check T3 before retrying. A timeout can leave a live worker.

Use **Connect to T3** in Settings even for local supervision. Triage queues supervisor messages as new turns so they cannot answer a question in the thread. Answer native T3 questions in T3. Replies from Triage and Grok refer to a specific job and question. If the connection lapses, reconnect to resume pending wakes and retry any failed reply.

On a slow link, the page keeps loading while data is still arriving. It gives up when nothing arrives for 15 seconds (20 for an original issue), or after two minutes in total. Decisions and other writes keep one fixed limit.

Approval notices accumulate in the run. Neon can read changes while busy and gets a single summary when free. The service checks worker status every minute and wakes Neon periodically even without a change. A closed GitHub issue with a running worker stays under supervision until Neon verifies the outcome and records it with `bin/triage done JOB`.

Workers with pending PR checks use T3’s `watch_pull_request` when available. After confirming the watch they report the PR and head with `TRIAGE: WAITING CHECKS`. When resumed they verify the current head, base, checks and reviews again. A watch grants no merge slot and does not cover post-merge CI or deployment.

The Agents view shows when a worker is on a different machine from the one Triage suggested at launch, for example after Neon recovers a failed launch elsewhere. Neon can give an optional reason with `bin/triage started JOB THREAD ENV --why "reason"`. Jobs launched before this was recorded show no comparison. Agents lists all unfinished jobs. For completed and cancelled jobs it shows the latest 50 in each group and gives the full counts.

New runs use automatic launches. A run already active during the upgrade retains its old launcher. Before switching it over, have Neon stop launching and register all outstanding starts. Resolve any uncertain launches and then run `bin/triage handover THREAD_ID` with the active supervisor's thread ID. Check `bin/triage list` for `"launcher": "triage"`. Neon still handles explicit `joinThread` additions and recovery.

## When something hangs

A command that passes its time limit is asked to stop but still waited for, so nothing is repeated while the first attempt may still be running. Commands that certainly change nothing pass `readOnly: true` to `run`. They are stopped at the limit along with anything they started. Leave the flag out if in doubt. `test/hang.test.js` lists the commands that use it.

Routine thread checks on this PC get 30 seconds. The monitor reads four threads at a time on each machine. Running out of that time changes nothing. The next check gets the full time, and only that one can report a thread as out of reach. After that the full time is tried again about every five minutes. A thread that answers slowly keeps the full time until it is faster.

A linked machine that did not answer last time holds up a refresh for two seconds at most. Its reply is still awaited in the background, and it gets no new work until that arrives. One-thread launches, the worker monitor and Recalculate wait for the reply before acting on a machine being out of reach.

## Grok bot

When configured, questions and the final rundown are posted to `GROK_WEBHOOK`, with the token from `~/.devbotbearer`. Anything that fails to send is retried.

Replies come back through MCP at `/mcp` (tools `waiting`, `progress`, `answer`) or `POST /hooks/answer` with `{"job": 1, "message": "..."}`. Both need `Authorization: Bearer <key>`, using the key in `data/grok-key`. That key can read and answer, but not approve or close issues or change settings. An answer does reach an agent with full access, so keep the key private.

## Set up supervised runs

Use a trusted Linux account on a machine that stays awake. Workers run with full access. The service reads T3’s local project database and provider caches, so run it as the same user as T3. No npm packages are required.

1. Clone this repository into `~/dev/triage`. Install Node 24 with npm, Python 3, Git, GitHub CLI, T3 Code with the `t3` CLI and Claude Code with the `claude` CLI. Run `gh auth login`. Check that the service user can fetch, push, sign commits, merge with merge commits and deploy the projects you plan to approve.
2. Start T3, open **No project** for the supervisor and add a GitHub checkout with an `origin` remote. Sign in to Claude Code for sorting and enable its Claude Agent provider in T3. The selected Claude configuration directory needs a readable `settings.json` (an empty JSON object is enough for default settings). Enable Antigravity with `gemini-pro-orchestrator-neon` and at least one supported worker model with effort options. Refresh T3’s model lists and usage limits.
3. The repository includes [model-routing-guide](skills/model-routing-guide/SKILL.md). Install that directory under `~/.agents/skills/` on agent hosts that lack the skill. Keep existing installations current. Triage loads the first guide found under `~/.claude2/skills`, `~/.agents/skills` or `~/.codex/skills`, then uses the bundled copy. An explicit `ROUTING_SKILL` directory takes precedence. Keep the scorer and model rules together when updating them.
4. Run these checks from the checkout with the same environment as the service. The doctor checks local configuration, GitHub authentication and available models without starting threads. It cannot prove deployment access or that a remote worker will start.

    npm test
    npm run doctor

For a disposable read-only smoke test, run the following command, open http://127.0.0.1:4191 and stop with Ctrl+C. Leave controls alone. Background work is off, but interactive actions can still change GitHub.

    NO_BACKGROUND=1 DATA_DIR="$(mktemp -d)" HOSTS=127.0.0.1 PORT=4191 npm start

### Install the service

The unit assumes `/usr/bin/node` and `~/dev/triage`. Adjust the unit paths and PATH for your host if needed. The default listener is loopback only. For overrides, copy [environment.example](systemd/environment.example) to `~/.config/issue-triage/environment` with mode 600. Keep local settings and credentials out of Git. When upgrading an older unit, transfer its HOSTS, PROXIES and GROK_WEBHOOK settings before replacing it. Set T3CODE_HOME if T3 uses a directory other than `~/.t3`.

    mkdir -p ~/.config/systemd/user
    cp systemd/issue-triage.service ~/.config/systemd/user/
    systemctl --user daemon-reload
    systemctl --user enable --now issue-triage
    systemctl --user is-active issue-triage

Open http://127.0.0.1:4190 locally. If your browser blocks that port, set `PORT=4191` in the environment file, restart the service and export `TRIAGE_URL=http://127.0.0.1:4191` for manual CLI commands. For unattended runs keep T3 and the user service running after logout.

Keep orchestrator mode enabled. Start with one low-risk approval in a test repository where deployment is safe. Check `bin/triage list` for launcher `triage`, follow the worker with `bin/triage board` and confirm Neon verifies the merged PR, deployment and closed issue before increasing limits. Only the owner can approve more work. Use **Connect to T3** in Settings before the first approval and verify each host’s project access.

Before restarting an existing service check that no job is starting. Restarting mid-launch can require manual reconciliation. Running workers survive a restart. Never start a second service on the same database.

### Network access

After a production restart, run `systemctl --user is-active issue-triage` and `node bin/triage health` on the server. Expect an active service and a JSON report with the launcher, limits, machines and issues. An idle run can have an empty issue list. The health check reads current jobs and cached machine information without contacting workers, saving suggestions or reconciling linked jobs. Keep using `bin/triage list` for supervision.

HOSTS is a comma-separated list of bind addresses. Keep 127.0.0.1 for the supervisor CLI. LAN clients need the key in `data/access-key`. Direct LAN traffic uses plain HTTP, so prefer a secure tunnel.

`PROXIES` lists machines, such as a Cloudflare tunnel host, that may forward a public hostname. Their visitors need no key, so the proxy must do its own sign-in: anyone it lets through can approve issues. `/mcp` and `/hooks/answer` always need the Grok key.

The ten-minute sync asks GitHub for a light list without issue text, then downloads only the issues that changed. Each repository is read in full after a restart, after a failed read and about once a day (`openIssues` in `lib/github.js`).

A repository is recognised by GitHub's own id, kept in the `repos` table, not by its name. After a rename its issues, sorting results, Later marks and jobs move to the new name at the next sync, and nothing is deleted. If two repositories have exchanged names, neither is changed and the page shows a sync error.

State is in `data/triage.sqlite`. The page's list is read from its `issue_list` index, which holds each issue without its body and comments, so listing stays quick as issues grow. An open page is then sent only what changed since the rev it holds (`lib/changes.js`), or everything if the server cannot be sure what that page has, such as after a restart. `NO_BACKGROUND=1` with another `DATA_DIR` and `PORT` runs a copy that never syncs or starts threads.

## Neon’s worker board

`bin/triage board` shows unfinished workers by repository. A shared worker appears once with all its job numbers. Each row includes its T3 address, the latest status, supervisor notes and PRs (repository, number, state and whether watched). A settled thread whose job is unfinished stays visible for verification or recovery.

Workers request the merge slot in their own final status line. They do not need to send a separate message. The monitor reads changed turns and batches updates for Neon. Neon checks the current evidence before granting a slot, records the grant with `note`, verifies deployment before releasing it and processes unrelated repositories in parallel. Only Neon can grant the next slot. A report alone never marks a job done.

On each pass Neon reads unfinished workers that stopped, checks for genuine waits and resumes the same thread with a concrete next step when safe. It records attempts and changes approach if a blocker persists. Active checks, other workers’ slots, pauses and withdrawals are respected. Neon finishes safe work first and asks only for indispensable input such as a private sign-in, access grant or unresolved owner decision. Other jobs continue while the owner is away.

### Checking several GitHub references

Run `bin/triage-lookup sample/app#12 sample/docs#8` for up to 20 issues or PRs across repositories. It uses the local GitHub CLI login and makes one read-only GraphQL request. Output follows input order. A missing record or API error fails the command, so retry smaller groups to isolate inaccessible references.

Use the summaries to plan which workers to read. A missing review decision or check rollup is unknown. Check the actual head, individual required checks, reviews, base, post-merge CI and rollout independently. This command cannot grant slots or mark jobs done.
