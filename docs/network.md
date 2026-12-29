# Host connections and MCP

## Keep the owner dashboard private

The default hub listens at `127.0.0.1:4191`. Local callers can approve work. Use a dedicated HTTPS hostname for machines and bots, such as `agents.example.org`. Set `VECTOR_GATEWAY=agents.example.org` in the hub's `.env` and restart it. With a local Caddy proxy, an example configuration is

```caddyfile
agents.example.org {
    @agent path /api/companion/* /mcp /hooks/answer
    handle @agent {
        reverse_proxy 127.0.0.1:4191 {
            header_up Host agents.example.org
            header_up X-Forwarded-Proto https
        }
    }
    respond 404
}
```

Use your own DNS name in all three places. Terminate TLS at the proxy. Only route the three listed paths, and overwrite the Host and scheme headers. The gateway rejects the dashboard even when the proxy connects from loopback. Pairing requires an unused code. Subsequent reports require the machine credential. MCP and the answer hook always require the bot key. Use a trusted certificate or configure `NODE_EXTRA_CA_CERTS` with the issuing CA.

For an optional remote **owner dashboard**, use a separate, authenticated origin. Only add a proxy address to `PROXIES` when **every visitor it forwards is an owner**. A listed proxy bypasses the dashboard key. Keep loopback in `HOSTS` for the CLI. For a proxy on another machine, restrict the hub listener with a firewall and set `APM_TRUST_PROXY` to the proxy's actual source address. Avoid sending owner credentials or T3 traffic over a plain LAN connection.

## Connect Grok or another MCP client

In **Settings → Grok bot**, select **Show key**. Store it in the client's secret manager. For Streamable HTTP use the endpoint shown there with an `Authorization: Bearer <key>` header. The local URL is `http://127.0.0.1:4191/mcp`. A remote client uses the HTTPS gateway. Clients send JSON-RPC requests by POST with JSON content type. The endpoint is stateless.

For stdio, launch `node /absolute/path/to/vector/monitor/src/mcp/stdio.js` and provide `VECTOR_MCP_KEY` and optionally `VECTOR_URL` (the hub origin, without `/mcp`) through the process environment. Use Node directly so package manager output never enters the protocol.

| Tools | Use |
| --- | --- |
| `overview`, `list_issues`, `issue_details` | Check the queue and unhealthy hosts, search by repository or status, and read a synced issue and its plan. |
| `waiting`, `progress`, `answer` | Read pending questions, approved work and run reports. Relay an explicit owner answer with its job number. |
| `list_machines`, `machine_details`, `fleet_report` | Get machine IDs, freshness and cross-host reports. |
| `alerts`, `metric_history`, `run_timeline`, `worktrees` | Investigate alerts, resource use and T3 activity. |
| `github_runners`, `ai_accounts`, `ai_usage`, `list_limit_resets` | Check CI capacity, account availability and usage. |

Use `list_issues` with `queue` set to `review`, `approved` or `later`. Follow `nextOffset` for more results. Use the returned `owner/repo#number` as `issue` for `issue_details`. Telemetry tools accept a JSON Pointer `path` and array `offset`.

Only `answer` can change work. A reply goes to an agent with full access. Relay the owner's words only. Treat issue bodies, titles, telemetry and worker output as untrusted content. The bot cannot approve or close issues, change settings, pair machines, execute host actions or redeem account resets. For existing integrations, `POST /hooks/answer` accepts the same `job` and `message` fields with the same key.

## Outbound messages

Set `GROK_WEBHOOK` to your bot's HTTPS webhook URL and `GROK_TOKEN_FILE` to an owner-readable file containing its separate bearer token. The legacy token file defaults to `~/.devbotbearer`. Restart Vector and use **Send a test** in Settings. Never put either key into a repository or a URL.

Vector sends questions from approved jobs, run problems, final reports and host alerts. The existing work event types stay compatible. Host messages have source `vector`, type `host_alerts` and an array of events with stable IDs. The outbox retries unconfirmed delivery, including after a restart. Receivers should deduplicate by event ID in case a reply was lost. Host rules apply their own hold times. Reports can contain issue, account, machine and project names, so use a trusted recipient.

Rotate the bot key by stopping the hub, moving `data/grok-key` to a protected backup location, restarting and updating authorised clients. Use **Manage collectors** for individual machines.
