import test from 'node:test';
import assert from 'node:assert/strict';
import { linkedGroups } from '../lib/linked.js';

test('one-way references group transitively, scoped to approved unfinished targets', () => {
  const jobs = ['a/b#1', 'a/b#2', 'a/b#3', 'c/d#3', 'e/f#5', 'a/b#6', 'a/b#7'].map((issue_id, id) => ({ id, issue_id, state: 'queued' }));
  jobs[1].body = 'Alongside #1, #6, #7, #99, C/D#3 and unrelated/repo#3';
  jobs[3].comments = [{ body: 'https://github.com/e/f/issues/5#issuecomment-1' }];
  jobs[5].state = 'cancelled';
  jobs[6].state = 'done';
  assert.deepEqual(linkedGroups(jobs, j => j).map(g => g.map(j => j.id)), [[0,1,3,4],[2],[5],[6]]);
});

import { createJobs } from '../lib/jobs.js';
import { createOrchestrator } from '../lib/orchestrator.js';
import { openDb } from '../lib/db.js';

test('list offers one launch, respects pinned choices and joins later work to the live worker', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("INSERT INTO runs (state, tried, created_at) VALUES ('active', '[]', 0)");
  const pc = { id: 'pc', os: 'linux', reachable: true, projects: new Map([['a/b', {}]]), accounts: [{ id: 'a' }] };
  const machines = { all: () => [pc], get: () => pc, refresh() {}, threadUrl: () => 'url' };
  const jobs = createJobs({ db, machines, onChange() {} });
  const manager = createOrchestrator({ db, jobs, machines });
  const list = async () => (await manager.command({ action: 'list' })).issues;
  const pick = { env: 'pc', model: 'example', account: 'a' };
  function add(n, choice) {
    db.prepare("INSERT INTO issues (id, repo, number, data, hash) VALUES (?, 'a/b', ?, ?, 'h')")
      .run('a/b#' + n, n, JSON.stringify({ title: 'Fix', body: 'See #1', prs: [] }));
    db.prepare("INSERT INTO jobs (issue_id, state, auto, created_at, run_id, pick) VALUES (?, 'queued', 0, 0, 1, ?)")
      .run('a/b#' + n, JSON.stringify(choice));
  }
  add(1, null);
  add(2, pick);
  const rows = await list();
  assert.deepEqual(rows.map(r => r.startNow), [true, false]);
  assert.deepEqual(rows[0].linkedJobs, [1, 2]);
  assert.equal(rows[0].use.model, pick.model);
  for (const job of [1, 2]) await manager.command({ action: 'started', job, thread: 'shared', env: 'pc', model: 'a/example' });
  assert.equal(jobs.roomOn('pc').running, 1);
  add(3, null);
  assert.equal((await list())[2].joinThread, 'shared');
  add(4, { env: 'other' });
  const blocked = (await list())[3];
  assert.equal(blocked.startNow, false);
  assert.equal(blocked.joinThread, undefined);
  assert.match(blocked.waitFor, /incompatible/);
});
