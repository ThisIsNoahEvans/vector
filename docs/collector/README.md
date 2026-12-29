# Vector collector

Install Node.js 24 with npm. Unzip this folder on the machine you want to monitor and keep it in a permanent location. In the folder with `package.json`, run

```sh
npm run collector
```

Enter the hub's HTTPS address and a single-use code from **Hosts → Add host**. The collector sends host metrics and T3 activity to the hub. It accepts no remote commands. No inbound network port or npm install is required.

Use the same OS account that runs T3. Stop with Ctrl+C and start again with the same command. To change hubs, run `npm run collector -- https://your-hub.example.org` and enter a fresh code. Revoke the previous pairing in **Hosts → Manage collectors**.

To start automatically on Linux, stop the foreground process after pairing and run `npm run service -- collector`. To undo it, run `systemctl --user disable --now vector-collector`. On macOS or Windows, configure a login task to run the absolute Node executable with the full path to `bin/collector.js`.

Keep the pairing file private. It uses the existing Agent PC Monitor configuration folder under the user profile. Set `APM_COMPANION_DIR` to a separate directory if you need independent pairings for two hubs.
