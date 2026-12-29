import { readFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { workers } from './linked.js';

/* This PC also runs GitHub Actions jobs. Neither side can see memory the other has promised but not used yet, so each looks at the other's recent starts. */

const YOUNG_JOB_MS = 3 * 60_000; // a CI job is installing and building by then, so its memory shows
const TICKS = 100; // clock ticks a second in /proc/PID/stat, the same on every Linux this runs on

/** How many CI jobs started here in the last three minutes. Read from the kernel, so it cannot be stale. 0 if it cannot be read. */
export async function youngCiJobs(proc = '/proc') {
  try {
    const uptime = parseFloat(await readFile(join(proc, 'uptime'), 'utf8'));
    const pids = (await readdir(proc)).filter((d) => /^\d+$/.test(d));
    const young = await Promise.all(pids.map(async (pid) => {
      try {
        const [exe] = (await readFile(join(proc, pid, 'cmdline'), 'utf8')).split('\0');
        if (!exe.endsWith('/bin/Runner.Worker')) return false;
        const stat = await readFile(join(proc, pid, 'stat'), 'utf8');
        const age = (uptime - Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]) / TICKS) * 1000;
        return age > -1000 && age < YOUNG_JOB_MS;
      } catch { return false; } // it ended while we looked
    }));
    return young.filter(Boolean).length;
  } catch { return 0; }
}

/** Where the runner autoscaler looks (runners/triage_hold.py). Memory-backed, private to this user and gone after a reboot. */
export const LAUNCHES = `/run/user/${process.getuid?.()}/issue-triage/launches.json`;
const RECENT_MS = 5 * 60_000; // matches triage_hold.py, which ignores anything older

/** When each recent worker on one machine was launched. Times only: nothing about the work. */
export function recentLaunches(jobs, env, now = Date.now()) {
  return workers(jobs.filter((j) => j.pick?.env === env && ['starting', 'running', 'waiting'].includes(j.state)))
    .map((j) => j.started_at ?? j.launchingAt).filter((at) => at > now - RECENT_MS).sort((a, b) => a - b);
}

/**
 * Keep the file in step with launches. Call the result on any change; it writes only when the list differs.
 * Entries run out by their own age, so a file left behind when Triage stops holds nothing for long.
 */
export function createLaunchFile({ read, file = LAUNCHES, delay = 200 }) {
  let written = null;
  let timer = null;
  let warned = false;
  function write() {
    timer = null;
    try {
      const text = JSON.stringify({ launches: read() });
      if (text === written) return;
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(`${file}.new`, text, { mode: 0o600 });
      renameSync(`${file}.new`, file); // a reader sees the old list or the new one, never half
      written = text;
      warned = false;
    } catch (e) {
      if (!warned) console.warn('launch file:', e.message);
      warned = true;
    }
  }
  return () => { timer ??= setTimeout(write, delay); };
}

/** Local Linux runner demand. A failed sampler must never block dispatch indefinitely. */
export function queuedCi(path = join(dirname(LAUNCHES), 'ci-queue.json'), now = Date.now()) {
  try {
    const { at, queued } = JSON.parse(readFileSync(path, 'utf8'));
    const age = now - at * 1000;
    return typeof at === 'number' && age >= 0 && age < 90_000 && Number.isSafeInteger(queued) && queued > 0 ? queued : 0;
  } catch { return 0; }
}
