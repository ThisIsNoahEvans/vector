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
  const machines = { all: () => [pc], get: () => pc, refresh() {}, read: (env, threadId) => ({ thread: { threadId } }), threadUrl: () => 'url' };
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
  assert.deepEqual(rows.map(r => r.startNow), [false, false]);
  assert.match(rows[0].waitFor, /automatically/);
  assert.deepEqual(rows[0].linkedJobs, [1, 2]);
  assert.equal(rows[0].use.model, pick.model);
  await assert.rejects(manager.command({ action: 'started', job: 1, thread: 'shared', env: 'other' }), /another machine/);
  for (const job of [1, 2]) await manager.command({ action: 'started', job, thread: 'shared', env: 'pc', model: 'a/example' });
  assert.equal(jobs.roomOn('pc').running, 1);
  add(3, null);
  assert.equal((await list())[2].joinThread, 'shared');
  add(4, { env: 'other' });
  const blocked = (await list())[3];
  assert.equal(blocked.startNow, false);
  assert.equal(blocked.joinThread, undefined);
  assert.match(blocked.waitFor, /incompatible/);
  await assert.rejects(manager.command({ action: 'brief', job: 4 }), /incompatible/);
  await assert.rejects(manager.command({ action: 'started', job: 4, thread: 'shared', env: 'pc' }), /another machine/);
});

test('machine-only picks survive omitted environments, mismatches and retries', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("INSERT INTO runs (state, tried, created_at) VALUES ('active', '[]', 0)");
  db.prepare("INSERT INTO issues (id, repo, number, data, hash) VALUES ('a/b#1','a/b',1,?,'h')")
    .run(JSON.stringify({ title: 'Fix', prs: [] }));
  const remote = { id: 'remote', os: 'linux', reachable: false, projects: new Map([['a/b', { root: '/repo', projectId: 'p' }]]),
    accounts: [{ id: 'a', driver: 'claudeAgent', models: [{ id: 'claude-opus-5-6', effort: { id: 'effort', values: ['medium', 'high'] } }] }] };
  const machines = { localId: 'pc', all: () => [remote], get: id => id === 'remote' ? remote : null,
    refresh() {}, threadUrl: () => 'url', read(env, threadId) {
      assert.equal(env, 'remote');
      return { thread: { threadId: 'worker' } };
    } };
  const jobs = createJobs({ db, machines, onChange() {} });
  const manager = createOrchestrator({ db, jobs, machines });
  await jobs.approve('a/b#1', { pick: { env: 'remote' } });
  jobs.set(1, { run_id: 1 });
  const row = async () => (await manager.command({ action: 'list' })).issues[0];
  assert.equal((await row()).startNow, false);
  remote.reachable = true;
  const { use } = await row();
  assert.equal(use.fixed, true);
  assert.equal(use.modelFixed, false);
  assert.equal(use.environmentId, 'remote');
  const started = { action: 'started', job: 1, thread: 'worker' };
  await assert.rejects(manager.command({ ...started, env: 'pc' }), /another machine/);
  await assert.rejects(manager.command({ ...started, thread: 'wrong' }), /verify/);
  assert.equal(jobs.all()[0].state, 'queued');
  await manager.command(started);
  await assert.rejects(manager.command({ ...started, env: 'pc' }), /another machine/);
  assert.equal(jobs.all()[0].pick.requiredEnv, 'remote');
  assert.deepEqual(jobs.all()[0].requested, { env: 'remote' });
  jobs.set(1, { pick: JSON.stringify({ env: 'pc' }) });
  await assert.rejects(manager.command({ ...started, env: 'pc' }), /another machine/);
});

test('a worker registered away from the suggested machine keeps both and an optional reason', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("INSERT INTO runs (state, tried, created_at) VALUES ('active', '[]', 0)");
  const hosts = ['pc', 'mac'].map(id => ({ id, label: id.toUpperCase(), os: 'linux', reachable: true, projects: new Map([['a/b', {}]]), accounts: [{ id: 'a' }] }));
  const machines = { localId: 'pc', all: () => hosts, get: id => hosts.find(h => h.id === id), refresh() {},
    read: (env, threadId) => ({ thread: { threadId } }), threadUrl: () => 'url' };
  const jobs = createJobs({ db, machines, onChange() {} });
  const manager = createOrchestrator({ db, jobs, machines });
  for (const n of [1, 2, 3]) {
    db.prepare("INSERT INTO issues (id, repo, number, data, hash) VALUES (?, 'a/b', ?, ?, 'h')")
      .run('a/b#' + n, n, JSON.stringify({ title: 'Fix', prs: [] }));
    db.prepare("INSERT INTO jobs (issue_id, state, auto, created_at, run_id, pick, note) VALUES (?, 'queued', 0, 0, 1, ?, '')")
      .run('a/b#' + n, JSON.stringify({ env: 'pc', model: 'example', account: 'a', requiredEnv: null }));
  }
  const job = n => jobs.all().find(j => j.id === n);
  await manager.command({ action: 'list' });
  assert.deepEqual(job(1).suggested, { env: 'pc', label: 'PC' });

  const started = { action: 'started', job: 1, thread: 'one', env: 'mac' };
  assert.match((await manager.command(started)).hint, /--why/);
  assert.equal(job(1).override_reason, null);
  assert.deepEqual(await manager.command({ ...started, why: '  PC cannot\n sign ' }), { ok: true });
  await manager.command(started); // registering again keeps the reason
  assert.equal(job(1).override_reason, 'PC cannot sign');
  assert.equal(job(1).suggested.env, 'pc');
  assert.equal(job(1).pick.env, 'mac');
  await manager.command({ ...started, thread: 'back', env: 'pc' });
  assert.equal(job(1).override_reason, null);

  // An ordinary launch records no reason, even if one is offered.
  await manager.command({ action: 'started', job: 2, thread: 'two', env: 'pc', why: 'not a change' });
  assert.equal(job(2).override_reason, null);

  // Older running jobs have no suggestion; a replacement is compared with the machine it left.
  jobs.set(3, { state: 'running', thread_id: 'old', suggested: null });
  assert.equal(job(3).suggested, null);
  await manager.command({ action: 'started', job: 3, thread: 'new', env: 'mac', why: 'PC offline' });
  assert.deepEqual([job(3).suggested.env, job(3).override_reason], ['pc', 'PC offline']);

  // The owner's pin still wins, reason or not.
  jobs.set(2, { pick: JSON.stringify({ env: 'pc', requiredEnv: 'pc' }) });
  await assert.rejects(manager.command({ action: 'started', job: 2, thread: 'two', env: 'mac', why: 'faster' }), /another machine/);
});

import { createMachines } from '../lib/machines.js';

for (const mismatch of [false, true]) test('pinned group launches once through T3 and ' +
  (mismatch ? 'stops on project mismatch' : 'verifies the remote worker'), async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("INSERT INTO runs (state, starts, tried, created_at) VALUES ('active', 4, '[]', 0)");
  const calls = [];
  const mcp = { async call(name, args) {
    calls.push({ name, args });
    if (name === 't3_thread_launch') return { threadId: 'worker' };
    if (name === 't3_thread_read') return { thread: { threadId: 'worker', projectId: mismatch ? 'wrong' : 'remote-project' }, items: [] };
    throw new Error(name);
  } };
  const hosts = ['pc', 'remote'].map(id => ({ id, local: id === 'pc', reachable: id === 'pc', os: 'linux',
    projects: new Map([['a/b', { title: 'Example', root: '/repo', projectId: id + '-project' }]]),
    accounts: [{ id: 'a', driver: 'claudeAgent', models: [{ id: 'claude-opus-5-6', effort: { id: 'effort', values: ['medium', 'high'] } }] }] }));
  const real = createMachines({ localId: 'pc', mcp });
  const machines = { ...real, all: () => hosts, get: id => hosts.find(m => m.id === id), refresh() {},
    read: (env, id) => id === 'neon' ? { thread: { threadId: id, status: 'running' } } : real.read(env, id) };
  const jobs = createJobs({ db, machines, onChange() {} });
  const manager = createOrchestrator({ db, jobs, machines, onChange() {} });
  for (const number of [1, 2]) {
    const id = 'a/b#' + number;
    db.prepare("INSERT INTO issues (id, repo, number, data, hash) VALUES (?, 'a/b', ?, ?, 'h')")
      .run(id, number, JSON.stringify({ number, title: 'Fix', url: 'issue-' + number, body: 'See #1', base: 'main', prs: [] }));
    await jobs.approve(id, { pick: number === 2 ? { env: 'remote' } : null });
    jobs.set(number, { run_id: 1 });
  }
  await manager.supervise();
  assert.equal(calls.length, 0);
  db.exec("UPDATE runs SET state = 'active', thread_id = 'neon'");
  await manager.supervise();
  assert.equal(calls.length, 0);
  hosts[1].reachable = true;
  await manager.supervise();
  await manager.supervise();
  assert.deepEqual(calls.map(c => [c.name, c.args.environmentId]), [['t3_thread_launch', 'remote'], ['t3_thread_read', 'remote']]);
  assert.equal(calls[0].args.projectId, 'remote-project');
  assert.match(calls[0].args.message, /issue-1[\s\S]*issue-2/);
  assert.equal(calls[1].args.threadId, 'worker');
  for (const j of jobs.all()) {
    assert.equal(j.state, mismatch ? 'needs_you' : 'running');
    assert.equal(j.thread_id, mismatch ? null : 'worker');
    assert.equal(j.pick.env, 'remote');
  }
});
