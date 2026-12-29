import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { run } from '../lib/run.js';
import { createLaunchFile, queuedCi, recentLaunches, youngCiJobs } from '../lib/runners.js';

const RUNNERS = join(import.meta.dirname, '../runners');
function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'triage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('only CI jobs that started in the last three minutes are counted', async (t) => {
  const proc = folder(t);
  writeFileSync(join(proc, 'uptime'), '10000.00 5.00\n');
  const add = (pid, exe, startedAt, stat = `${pid} (Runner (x) y) S ${Array(18).fill(0).join(' ')} ${startedAt * 100} 0 0`) => {
    mkdirSync(join(proc, String(pid)));
    writeFileSync(join(proc, String(pid), 'cmdline'), `${exe}\0spawnclient\0`);
    if (stat) writeFileSync(join(proc, String(pid), 'stat'), stat);
  };
  const worker = '/srv/runner/bin/Runner.Worker';
  add(1, worker, 9990); add(2, worker, 9821); // young
  add(3, worker, 9819); add(4, worker, 100); // settled
  add(5, worker, 10_500); // an impossible age
  add(6, '/srv/runner/bin/Runner.Listener', 9990); // idle
  add(7, worker, 0, null); add(8, worker, 0, 'junk'); // ended, or unreadable
  assert.equal(await youngCiJobs(proc), 2);
  assert.equal(await youngCiJobs(join(proc, 'missing')), 0);
});

test('launches listed for the autoscaler are recent, on this PC and one per worker', () => {
  const now = 10_000_000;
  const job = (over) => ({ state: 'running', pick: { env: 'pc' }, started_at: now - 1000, ...over });
  assert.deepEqual(recentLaunches([
    job({}), job({ state: 'starting', started_at: null, launchingAt: now - 10 }),
    job({ thread_id: 't', started_at: now - 2000 }), job({ thread_id: 't', started_at: now - 2000 }),
    job({ started_at: now - 300_000 }), job({ pick: { env: 'mac' } }), job({ pick: null }), job({ state: 'needs_you' }),
    job({ state: 'starting', started_at: null }), // not launched yet
  ], 'pc', now), [now - 2000, now - 1000, now - 10]);
});

test('the launch file is private, holds only times and is rewritten only when they change', async (t) => {
  const file = join(folder(t), 'run/launches.json');
  let list = [5, 6];
  let reads = 0;
  const note = createLaunchFile({ file, delay: 1, read: () => { reads += 1; return list; } });
  note(); note(); note();
  await sleep(30);
  assert.equal(reads, 1); // a burst of changes is one write
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { launches: [5, 6] });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(existsSync(`${file}.new`), false);
  const { ino } = statSync(file);
  note(); await sleep(30);
  assert.equal(statSync(file).ino, ino);
  list = []; note(); await sleep(30);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { launches: [] });
});

test('the autoscaler hold is bounded, runs out by itself and ignores anything it cannot trust', async (t) => {
  const dir = folder(t);
  const now = 1_800_000_000;
  const ago = (...s) => ({ launches: s.map((x) => (now - x) * 1000) });
  const cases = [
    [ago(0, 10, 299), 2.25], [ago(300, 9999), 0], [ago(-4), 0.75], [ago(-60), 0], [ago(...Array(200).fill(1)), 3.75],
    [{ launches: [null, 'x', true, {}, -1, 1e308] }, 0], [{ launches: null }, 0], [{}, 0], [[], 0], [7, 0],
    ['{"launches": [NaN, Infinity]}', 0], ['{"launches": [', 0], ['', 0], [`{"launches": [${'1,'.repeat(70_000)}1]}`, 0],
  ];
  cases.forEach(([c], i) => writeFileSync(join(dir, `${i}`), typeof c === 'string' ? c : JSON.stringify(c)));
  const code = `import sys; sys.path.insert(0, sys.argv[1]); sys.dont_write_bytecode = True
from triage_hold import held_gb
print([held_gb(f"{sys.argv[2]}/{i}", ${now}) for i in range(${cases.length + 1})])`; // the last file is missing
  assert.deepEqual(JSON.parse(await run('python3', ['-c', code, RUNNERS, dir])), [...cases.map(([, gb]) => gb), 0]);
});

// The parts of the installed script the patch touches. The rest stays on that PC.
const EXCERPT = `#!/usr/bin/env python3
import json, os, shutil, subprocess, sys, time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
BASE = [f"runner-{n}" for n in range(1, 9)]
RESERVE_GB = 5.0
JOB_GB = 1.0
YOUNG_JOB_GB = 0.75
YOUNG_MAX_GB = 2.0
MAX_STALL = 10.0


def idle_allowed(mem, stalled, young):
    """How many idle runners there is memory for, if each were to take a job now."""
    if stalled >= MAX_STALL:
        return 0
    return max(0, int((mem - min(young * YOUNG_JOB_GB, YOUNG_MAX_GB) - RESERVE_GB) / JOB_GB))


def may_run(name):
    return True


print(json.dumps([idle_allowed(13, 0, 0), idle_allowed(2, 0, 9), idle_allowed(13, 50, 0)]))
`;
test('the patch lowers burst runners for new agents, and changes nothing without the module', async (t) => {
  const dir = folder(t);
  const script = join(dir, 'autoscale.py');
  writeFileSync(script, EXCERPT);
  const allowed = async () => JSON.parse(await run('python3', ['-B', script]));
  assert.deepEqual(await allowed(), [8, 0, 0]);
  await run('patch', ['--fuzz=0', script, join(RUNNERS, 'autoscale.patch')]);
  assert.deepEqual(await allowed(), [8, 0, 0]); // no module
  writeFileSync(join(dir, 'triage_hold.py'), 'def broken(');
  assert.deepEqual(await allowed(), [8, 0, 0]);
  writeFileSync(join(dir, 'triage_hold.py'), 'held_gb = lambda: 3.75');
  assert.deepEqual(await allowed(), [4, 0, 0]);
});

test('queued CI defers only new local agents until cleared or stale', async t => {
  const { capacity } = await import('../lib/machines.js');
  const path = join(folder(t), 'queue');
  let now = 100000;
  const machine = { id: 'pc', local: true, reachable: true, readCiQueue: () => queuedCi(path, now) };
  const jobs = [{ state: 'running', started_at: 0, pick: { env: 'pc' } }];
  const room = () => capacity(machine, { jobs, now });
  assert.ok(room().room);
  writeFileSync(path, JSON.stringify({ at: 100, queued: 3 }));
  assert.equal(room().running, 1);
  assert.equal(room().room, 0);
  assert.match(room().why, /CI/);
  assert.ok(capacity({ ...machine, local: false }).room);
  now += 90000;
  assert.ok(room().room);
  now -= 90000;
  writeFileSync(path, JSON.stringify({ at: 100, queued: 0 }));
  assert.ok(room().room);
  writeFileSync(path, '{');
  assert.ok(room().room);
});
