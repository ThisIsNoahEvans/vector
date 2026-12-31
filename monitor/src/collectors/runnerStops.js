import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

async function lastStop(name) {
  const { stdout } = await exec('journalctl', [
    '--user', '-b', '-u', 'gh-runner-autoscale.service', '-q', '-n', '1',
    '-g', `^stopped ${name} `, '-o', 'json', '--output-fields=MESSAGE',
  ], { timeout: 4000 });
  return stdout.trim() ? Number(JSON.parse(stdout).__MONOTONIC_TIMESTAMP) : 0;
}

// systemctl stop waits for the unit to go inactive. Python can buffer the
// subsequent "stopped NAME ..." line until the end of the autoscaler tick.
// Both timestamps are microseconds since boot, independent of wall clock changes.
export function createStopLookup(read = lastStop) {
  const cache = new Map();
  return async (name, since, now = Date.now()) => {
    if (!Number.isSafeInteger(since) || since <= 0 || !/^[\w-]+$/.test(name)) return false;
    const previous = cache.get(name);
    if (previous?.since === since && now < previous.expires) return previous.match;
    let match = false;
    try {
      const logged = await read(name);
      match = logged >= since && logged - since <= 10_000_000;
    } catch {
      // Missing journal access must never hide an outage.
    }
    // Retry misses well within the notification hold, including journal flush races.
    cache.set(name, { since, match, expires: match ? Infinity : now + 15_000 });
    return match;
  };
}
