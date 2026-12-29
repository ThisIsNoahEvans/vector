#!/usr/bin/env node
// Pair once interactively so the code stays out of shell history and process lists.
import { createInterface } from 'node:readline/promises';
import { defaultConfigDir, pair, readConfig, runCompanion } from '../monitor/src/transport/companion.js';
import { probe } from '../monitor/src/collectors/pcProbe.js';
import { join } from 'node:path';

async function start() {
  const dir = defaultConfigDir();
  let config = readConfig(dir);
  const [host] = process.argv.slice(2);
  if (host || !config) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const url = host || await prompt.question('Vector hub URL (https://…): ');
      const code = await prompt.question('One-time code from Hosts → Add host: ');
      await pair({ host: url.trim(), code: code.trim(), dir });
      config = readConfig(dir);
    } finally { prompt.close(); }
  }
  const collector = await runCompanion({ config, probe, fleetDir: join(import.meta.dirname, '../monitor/src/fleet') });
  console.log(`Vector collector reporting to ${config.host}. Remote commands are off.`);
  for (const event of ['SIGTERM', 'SIGINT']) process.once(event, () => collector.stop().finally(() => process.exit(0)));
  await collector.done;
}
start().catch((err) => { console.error(err.message); process.exitCode = 1; });
