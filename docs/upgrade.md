# Move to Vector

1. Back up both installations' configuration and state. Record the current commit of each checkout and its service unit. Keep the backups outside Git. Check `node bin/triage health` on the existing hub and wait until no worker is starting.
2. Stop the old issue service before moving its database. Keep the existing Triage `data/` directory, or point `DATA_DIR` at it. This preserves approval history, the owner key, the bot key, T3 authorisation and outstanding questions. The Vector alert outbox is an additive SQLite table.
3. For a full monitor cutover, stop the old monitor before pointing `APM_DATA_DIR` at its state directory. Otherwise keep the new default (`DATA_DIR/monitor`) for independent history, pairings and subscriptions. Copy only settings you need. Never run two processes against the same history and pairing files.
4. Existing Triage user units can retain their original port and environment file. The default for fresh installs is 4191. Port 4190 needs an HTTPS proxy for browser and collector access. Use `TRIAGE_URL` for a CLI on a different origin. To retain old SSH readings, set `APM_SSH_PCS` and `APM_RUNNER_PEERS` while adding collectors. Set `VECTOR_BACKUP_HOSTS` to comma-separated T3 label suffixes for machines that should be used last.
5. Start Vector. Check **Overview**, **Hosts**, **Waiting agents**, and `node bin/triage health`. Reconnect collectors if the host address changed. The new MCP endpoint uses the Triage bot key. Existing standalone monitor keys do not grant owner access to Vector.

For rollback, wait for launches to finish, stop Vector and start the previous services against their own state. Keep any new SQLite work and event records. Restore a backup only after accounting for work that happened since it was taken. Do not replay uncertain approvals.

The optional external runner scripts now require an explicit organisation allowlist. Configure `VECTOR_CI_ORG` and the runner directory prefix before upgrading those services. See [runner integration](../runners/README.md).

## Dashboard bookmarks

Old Vector links such as `/inspect/#machine/local/history` open the same host and section in the main workspace. New links use `/#machine/local/history`. A saved theme is kept on the same browser and origin. If you have Vector open during an upgrade, finish or copy any unsent replies before refreshing the page.
