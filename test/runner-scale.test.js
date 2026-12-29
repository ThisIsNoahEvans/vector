import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readScale, waitingRuns } from '../src/collectors/runnerScale.js';
import { runnerPeers } from '../src/collectors/runnerPeers.js';

test('missing and corrupt files are distinct from an empty queue', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'apm-scale-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'ci-queue.json'), '{');
  assert.equal((await readScale(dir, dir)).queue, null);
  await writeFile(join(dir, 'ci-queue.json'), JSON.stringify({ at: 123, queued: 0 }));
  assert.deepEqual((await readScale(dir, dir)).queue, { at: 123, queued: 0 });
});

test('only waiting runs are exposed, once per run even when both pools qualify', () => {
  const active = { demo: [10, 20], private: [30], other: [40] };
  const counts = { 10: [123, [2, 2]], 20: [123, [0, 0]], 40: [123, [-1, 1]] };
  assert.deepEqual(waitingRuns({ active, counts }), [{ repo: 'demo', id: 10, at: 123, pc: 2, server: 2 }]);
});

test('queue information expires with its peer', async () => {
  const pool = { queue: { at: 1, queued: 2 } };
  const poll = runnerPeers('peer', async () => ({ at: 100, runners: [], pool }));
  poll(100);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(Object.values(poll(101).pools), [pool]);
  assert.deepEqual(poll(40000).pools, {});
});
