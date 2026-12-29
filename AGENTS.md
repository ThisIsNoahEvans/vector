# Issue triage

A web app the owner uses to review GitHub issues across their T3 projects. Approved issues are run by agents, day and night. See `README.md` for how it works.

- Node 24, ES modules, no dependencies and no build step. Keep it that way unless there is a strong reason.
- `npm test` runs the tests.
- **`~/dev/triage` is the live app.** The `issue-triage` user service runs `main` from this checkout. Do issue work in a worktree, and never switch branches here.
- `data/` is live state and secrets: the database, access keys and T3 sign-in. It is not in git. Never print, copy into an issue, or delete it.
- To try a change, run a copy with its own `DATA_DIR` and `PORT`, and `NO_BACKGROUND=1` so it never starts threads. Node's `fetch` and browsers refuse port 4190, so use `node:http` for scripts.

## Deploy

After merging to `main`, on `ubuntu-pc`:

    cd ~/dev/triage && git pull --no-rebase && npm test && systemctl --user restart issue-triage

If `systemd/issue-triage.service` changed, copy it to `~/.config/systemd/user/` and run `systemctl --user daemon-reload` before the restart.

Then check `systemctl --user is-active issue-triage` and `node bin/triage health`. Restarting does not stop running agents, but an issue in the `starting` state is sent back to the owner, so wait until none is.

## Rules to keep

- Models: the `model-routing-guide` skill decides, and its `models.json` holds the banned ones. Never add a way round it.
- Approval means build, merge and deploy. Only the owner approves; agents and the Grok key cannot.
- `/mcp` and `/hooks/answer` always need the Grok key. Only machines in `PROXIES` may skip the access key.
