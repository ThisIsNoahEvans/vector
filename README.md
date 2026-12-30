# Vector

Vector is a self-hosted workspace for people running T3 Code. Review GitHub issues, supervise approved jobs and check the machines running them. One Linux hub serves the interface and collects its own metrics. Each additional computer runs an outbound collector.

![Vector overview with sample issues, agents, host health and hub activity](docs/overview.png)

## Start the hub

Use a Linux machine with Node.js 24 or later and npm. Unzip `vector.zip` or clone this repository, open the folder containing `package.json` and run

```sh
npm start
```

Open [Vector on this computer](http://127.0.0.1:4191). The first run creates a private `data/` directory. There are no npm dependencies, build steps or configuration files to create. Host monitoring works before you connect T3. To try monitoring without syncing issues or starting workers, use `NO_BACKGROUND=1 npm start`. Interactive writes still work.

**Use a trusted single-user machine.** Local connections have owner access. If T3 is already installed, Vector reads its projects, syncs GitHub issues and can use a signed-in Claude account to classify them. Approvals authorise full-access agents to build, merge and deploy. The dashboard exposes issue text, local paths and process information. Keep it on loopback or behind an authenticated HTTPS reverse proxy.

- **Overview** brings the issue queue, active jobs, host status and hub load together.
- **Issues** opens the decision queue. Select one or many, check the plan, then approve, defer or close. Approved jobs have a ten-second undo window.
- **Agents** shows worker placement, progress, answers and completed runs. Use **Waiting agents** for questions from workers and native T3 requests.
- **Hosts** shows health, live usage and active agents for each machine. Open a host and choose **System**, **Performance**, **T3 activity**, **AI usage**, **CI runners** or **Storage** to keep inspecting that machine. Select the host name to switch machines. Available sections depend on what the hub or collector can report.
- **Waiting agents** and **Unhealthy hosts** stay in the header. Use either shortcut while reviewing work. Unsent notes, comments and replies stay in the current tab as you move between sections. Reloading or closing the tab clears them.
- **Theme** follows the operating system. Pick Light, Dark or Slate in the sidebar to override it on this device. On phones, tap **More** to open the sidebar.

## Add another machine

1. Give the hub a reachable HTTPS address. The [gateway guide](docs/network.md) shows how to expose only the collector and bot routes. The remote PC needs no incoming port.
2. In **Hosts → Add host**, download the collector ZIP, then enter a name and create a single-use code. If you cloned the source, run `npm run release` first to enable the download. It expires after ten minutes.
3. On Linux, macOS or Windows, install Node.js 24 with npm. Unzip `vector-collector.zip` or use the full repository. In that folder run `npm run collector` as the person running T3. Enter the HTTPS URL and code when prompted.
4. Leave the collector running. It reports about every ten seconds, reconnects after sleep and remembers its pairing. Run `npm run collector` again after a restart. To pair to a different hub, use `npm run collector -- https://your-hub.example.org`.

Reports carry machine measurements and T3 activity, including thread titles, project information and provider usage where available. This collector accepts no remote commands. The hub labels old measurements as last known and excludes disconnected workers from current activity. **Hosts → Manage collectors** revokes a pairing.

### Start automatically

On Linux with systemd, stop the foreground process and run `npm run service -- hub` or, after pairing, `npm run service -- collector`. Run it from the directory you intend to keep. Append `--print` to inspect the generated unit. For unattended hosts, configure user lingering if needed. To stop autostart, run `systemctl --user disable --now vector-hub` or substitute `vector-collector`.

For a Mac LaunchAgent or a Windows Task Scheduler login task, use the absolute Node executable with the absolute path to `bin/collector.js` as its argument. Start it under the same account used for pairing and enable restart on failure.

## Connect work and bots

Start T3 Code, add a GitHub checkout with an origin remote and sign in with `gh auth login`. Restart Vector if you installed T3 after starting the hub. Choose **Settings → Connect to T3**. Run `npm run doctor` to check supervised work prerequisites. The [work guide](docs/work.md) covers agent providers, the bundled routing policy, GitHub sync and machine selection. Collector pairing provides telemetry. T3 authorisation controls where jobs can run.

Use **Settings → Grok bot** for the MCP address and key. The [MCP and notifications guide](docs/network.md) covers all 17 tools, the stdio adapter, webhook delivery and the owner access boundary. Webhook notifications are optional.

## Operate and update

Copy [the sample settings](.env.example) to `.env` only for overrides. Keep the file private. Exported variables take precedence. Default state lives in `data/`, including the issue database, owner and bot keys, T3 sign-in, and the monitor's `monitor/` subdirectory. Back up this directory securely. Never run two hubs against the same state.

For an upgrade or rollback, see [moving from Triage and Agent PC Monitor](docs/upgrade.md). The [standalone monitor reference](monitor/README.md) describes individual sensors, alerts and legacy advanced settings. Its listener and sign-in instructions apply only to standalone mode.

### Development and releases

Run `npm test` on Node 24 and `python3 -B -m unittest discover -s runners` for the optional CI helpers. Use a disposable data directory and a separate port for local tests.

```sh
NO_BACKGROUND=1 DATA_DIR="$(mktemp -d)" PORT=4192 npm start
```

From a Git checkout, `npm run release` checks committed files for common private configuration and credential patterns and writes the hub and collector ZIPs under `dist/`. The command stays local. Review the release contents and repository history before making a private repository public. The archive check only covers the current committed tree.

The imported monitor retains its [MIT licence](monitor/LICENSE). Font licences ship alongside their assets. Review licensing for the rest of the code before redistributing.
