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

import { queuePanel, standbyReason } from '../src/public/runnerQueue.js';

test('show shared runs once, keep pool counts separate and expire stale data', () => {
  const runners = [{ state: 'standby', scopeKind: 'org', repo: 'example' }, { pcId: 'other', host: '<peer>' }];
  const pool = { queue: { at: 100, queued: 4 }, decision: { at: 100, reason: 'Load <test>' },
    runs: [{ at: 100, id: 42, repo: 'demo', pc: 4, server: 4 }] };
  const pools = { local: pool, other: pool };
  const html = queuePanel(runners, pools, true, 120000);
  assert.equal(html.match(/4 waiting/g).length, 2);
  assert.equal(html.match(/actions\/runs\/42/g).length, 1);
  assert.match(html, /Load &lt;test&gt;/);
  assert.match(html, /&lt;peer&gt;/);
  assert.doesNotMatch(html, /8 waiting/);
  assert.match(standbyReason(pool, 160000), /out of date/);
  assert.doesNotMatch(queuePanel(runners, pools, true, 190000), /4 waiting|href=/);
  assert.match(queuePanel(runners, {}), /Queue unavailable/);
  assert.doesNotMatch(queuePanel(runners.slice(1), pools, true, 110000), /demo/);
});

test('workload mix and seven-day host report travel with the queue', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'apm-history-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const queue = { at: 123, queued: 5, heavy: 1, light: 2 };
  await writeFile(join(dir, 'ci-queue.json'), JSON.stringify(queue));
  await writeFile(join(dir, '.ci-history.json'), JSON.stringify({ at: 123, days: Array(7).fill({ jobs: 5 }) }));
  const result = await readScale(dir, dir);
  assert.deepEqual(result.queue, queue);
  assert.equal(result.history.days[0].jobs, 5);
});

test('history isolates hosts, shows measured zeros and flags missing or stale reports', async () => {
  const { historyPanel } = await import('../src/public/runnerQueue.js');
  const day = { jobs: 4, wait: 0, duration: 61, samples: 5, memory: 2.5, load: 1, cores: null };
  const pools = { peer: { history: { at: 100, days: [day], classes: { heavy: day } },
    queue: { at: 100, queued: 4, heavy: 2, light: 1 } } };
  const runners = [{ pcId: 'peer', host: '<remote>' }];
  const html = historyPanel(runners, pools, 300000);
  assert.match(html, /out of date/);
  assert.match(html, /0s<\/td><td>1m 1s/);
  assert.match(html, /Browser \/ E2E/);
  assert.doesNotMatch(html, /<remote>|This PC/);
  assert.match(historyPanel([{}], pools), /unavailable/);
  assert.match(queuePanel(runners, pools, true, 110000), /2 browser \/ E2E · 1 light scans · 1 standard/);
});
