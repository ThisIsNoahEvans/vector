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

test('refreshing a verified shared worker reconciles auto-routed siblings without losing state or details', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("INSERT INTO runs (state, tried, created_at) VALUES ('active', '[]', 0)");
  const pc = {
    id: 'pc', label: 'PC', os: 'linux', reachable: true,
    projects: new Map([['a/b', { projectId: 'p' }]]),
    accounts: [
      { id: 'a1', driver: 'claudeAgent', models: [{ id: 'claude-opus-5-6', effort: { id: 'effort', values: ['medium', 'high'] } }] },
      { id: 'a2', driver: 'antigravity', models: [{ id: 'gemini-4-neon', effort: { id: 'effort', values: ['medium', 'high'] } }] },
    ],
  };
  let threadState = { threadId: 'shared', providerInstanceId: 'a1', model: 'claude-opus-5-6' };
  const machines = {
    localId: 'pc', all: () => [pc], get: id => id === 'pc' ? pc : null, refresh() {},
    read: (env, threadId) => ({ thread: threadId === 'shared' ? { ...threadState } : { threadId } }),
    threadUrl: () => 'url',
  };
  const jobs = createJobs({ db, machines, onChange() {} });
  const manager = createOrchestrator({ db, jobs, machines });
  const list = async () => (await manager.command({ action: 'list' })).issues;
  const job = id => jobs.all().find(j => j.id === id);
  function add(n, { pick = null, auto = 1, requested = {}, note = '' } = {}) {
    db.prepare("INSERT INTO issues (id, repo, number, data, hash) VALUES (?, 'a/b', ?, ?, 'h')")
      .run('a/b#' + n, n, JSON.stringify({ title: 'Fix ' + n, body: 'See #1', prs: [] }));
    db.prepare("INSERT INTO jobs (issue_id, state, auto, created_at, run_id, pick, requested, note) VALUES (?, 'queued', ?, 0, 1, ?, ?, ?)")
      .run('a/b#' + n, auto, pick ? JSON.stringify(pick) : null, JSON.stringify(requested), note);
  }

  // Two auto-routed jobs share a worker, one with a machine-only pin, waiting state, detail and note.
  add(1, { pick: { env: 'pc', requiredEnv: 'pc' }, requested: { env: 'pc', label: 'PC' }, note: 'keep note' });
  add(2);
  await manager.command({ action: 'started', job: 1, thread: 'shared', env: 'pc', model: 'a1/claude-opus-5-6' });
  await manager.command({ action: 'started', job: 2, thread: 'shared', env: 'pc', model: 'a1/claude-opus-5-6' });
  jobs.set(1, {
    state: 'waiting', detail: 'Watching PR #9',
    pick: JSON.stringify({ env: 'pc', requiredEnv: 'pc', label: 'PC', account: 'a1', model: 'claude-opus-5-6', effort: 'high' }),
  });

  // Switch the worker's model on T3 and re-register only job 2.
  threadState = { threadId: 'shared', providerInstanceId: 'a2', model: 'gemini-4-neon' };
  await assert.rejects(
    manager.command({ action: 'started', job: 2, thread: 'shared', env: 'pc', model: 'a1/claude-opus-5-6' }),
    /T3 reports a2\/gemini-4-neon/
  );
  await manager.command({ action: 'started', job: 2, thread: 'shared', env: 'pc', model: 'a2/gemini-4-neon' });

  // Sibling job 1 was refreshed in place while preserving state, detail, note and explicit machine pin.
  assert.equal(job(1).state, 'waiting');
  assert.equal(job(1).detail, 'Watching PR #9');
  assert.equal(job(1).note, 'keep note');
  assert.equal(job(1).pick.account, 'a2');
  assert.equal(job(1).pick.model, 'gemini-4-neon');
  assert.equal(job(1).pick.requiredEnv, 'pc');
  assert.deepEqual(job(1).requested, { env: 'pc', label: 'PC' });

  // A third compatible auto-routed job can join without manual repair.
  add(3);
  const rows = await list();
  assert.equal(rows.find(r => r.job === 3).joinThread, 'shared');

  // Even if stale automatic records already exist in the DB, describeGroup reconciles them via T3.
  jobs.set(1, {
    state: 'waiting', detail: 'Still watching PR #9',
    pick: JSON.stringify({ env: 'pc', requiredEnv: 'pc', label: 'PC', account: 'a1', model: 'claude-opus-5-6', effort: 'high' }),
  });
  const reconciled = await list();
  assert.equal(reconciled.find(r => r.job === 3).joinThread, 'shared');
  assert.equal(job(1).state, 'waiting');
  assert.equal(job(1).detail, 'Still watching PR #9');
  assert.equal(job(1).pick.account, 'a2');
  assert.equal(job(1).pick.model, 'gemini-4-neon');
  assert.equal(job(1).pick.requiredEnv, 'pc');
});

test('conflicting pins, multiple workers and unverified or forbidden models still block shared joins', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("INSERT INTO runs (state, tried, created_at) VALUES ('active', '[]', 0)");
  const pc = {
    id: 'pc', label: 'PC', os: 'linux', reachable: true,
    projects: new Map([['a/b', { projectId: 'p' }]]),
    accounts: [
      { id: 'a1', driver: 'claudeAgent', models: [{ id: 'claude-opus-5-6', effort: { id: 'effort', values: ['medium', 'high'] } }] },
      { id: 'a2', driver: 'antigravity', models: [{ id: 'gemini-4-neon', effort: { id: 'effort', values: ['medium', 'high'] } }] },
    ],
  };
  let readImpl = (env, threadId) => ({ thread: { threadId, providerInstanceId: 'a2', model: 'gemini-4-neon' } });
  const machines = {
    localId: 'pc', all: () => [pc], get: id => id === 'pc' ? pc : null, refresh() {},
    read: (env, threadId) => readImpl(env, threadId), threadUrl: () => 'url',
  };
  const jobs = createJobs({ db, machines, onChange() {} });
  const manager = createOrchestrator({ db, jobs, machines });
  const list = async () => (await manager.command({ action: 'list' })).issues;
  const job = id => jobs.all().find(j => j.id === id);
  function add(n, { state = 'queued', thread = null, pick = null, auto = 1, requested = {} } = {}) {
    db.prepare("INSERT INTO issues (id, repo, number, data, hash) VALUES (?, 'a/b', ?, ?, 'h')")
      .run('a/b#' + n, n, JSON.stringify({ title: 'Fix ' + n, body: 'See #1', prs: [] }));
    db.prepare("INSERT INTO jobs (issue_id, state, auto, thread_id, created_at, run_id, pick, requested) VALUES (?, ?, ?, ?, 0, 1, ?, ?)")
      .run('a/b#' + n, state, auto, thread, pick ? JSON.stringify(pick) : null, JSON.stringify(requested));
  }

  // Two auto-routed jobs with stale mismatch + one queued auto-routed job.
  add(1, { state: 'running', thread: 'shared', pick: { env: 'pc', account: 'a1', model: 'claude-opus-5-6' } });
  add(2, { state: 'running', thread: 'shared', pick: { env: 'pc', account: 'a2', model: 'gemini-4-neon' } });
  add(3);

  // 1. Unverified: T3 omits providerInstanceId/model -> stays held.
  readImpl = (env, threadId) => ({ thread: { threadId } });
  assert.equal((await list()).find(r => r.job === 3).joinThread, undefined);
  assert.match((await list()).find(r => r.job === 3).waitFor, /incompatible/);
  assert.equal(job(1).pick.model, 'claude-opus-5-6');

  // 2. Unverified: T3 read fails -> stays held.
  readImpl = () => { throw new Error('offline'); };
  assert.equal((await list()).find(r => r.job === 3).joinThread, undefined);

  // 3. Unverified: unknown account on machine -> stays held.
  readImpl = (env, threadId) => ({ thread: { threadId, providerInstanceId: 'ghost', model: 'gemini-4-neon' } });
  assert.equal((await list()).find(r => r.job === 3).joinThread, undefined);

  // 4. Forbidden: banned model (Carbon) -> stays held.
  readImpl = (env, threadId) => ({ thread: { threadId, providerInstanceId: 'a2', model: 'gemini-3-carbon' } });
  assert.equal((await list()).find(r => r.job === 3).joinThread, undefined);

  // 5. Forbidden: cross-provider model (Claude on Antigravity) -> stays held.
  readImpl = (env, threadId) => ({ thread: { threadId, providerInstanceId: 'a2', model: 'claude-opus-5-6' } });
  assert.equal((await list()).find(r => r.job === 3).joinThread, undefined);

  // 6. Explicit model/effort pin on sibling is never overwritten and keeps blocking.
  readImpl = (env, threadId) => ({ thread: { threadId, providerInstanceId: 'a2', model: 'gemini-4-neon' } });
  const pinned = { env: 'pc', requiredEnv: 'pc', account: 'a1', model: 'claude-opus-5-6', effort: 'high' };
  jobs.set(1, { auto: 0, pick: JSON.stringify(pinned), requested: JSON.stringify(pinned) });
  const blockedByPin = (await list()).find(r => r.job === 3);
  assert.equal(blockedByPin.joinThread, undefined);
  assert.match(blockedByPin.waitFor, /incompatible/);
  assert.deepEqual(job(1).pick, pinned);

  // 7. Multiple real workers still block even when models match.
  jobs.set(1, { auto: 1, thread_id: 'other', pick: JSON.stringify({ env: 'pc', account: 'a2', model: 'gemini-4-neon' }), requested: '{}' });
  const blockedByMulti = (await list()).find(r => r.job === 3);
  assert.equal(blockedByMulti.joinThread, undefined);
  assert.match(blockedByMulti.waitFor, /multiple workers/);
});

test('health reports queued placements and stale linked workers with SQLite writes disabled', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const pc = { id: 'pc', os: 'linux', reachable: true, projects: new Map([['a/b', {}]]), accounts: [{ id: 'a' }] };
  const calls = [];
  const machines = {
    localId: 'pc', all: () => [pc], get: () => pc, threadUrl: () => 'url',
    refresh: () => calls.push('refresh'), start: () => calls.push('start'), send: () => calls.push('send'),
    queue: () => calls.push('queue'), read() {
      calls.push('read');
      return { thread: { threadId: 'shared', providerInstanceId: 'a', model: 'current' } };
    },
  };
  const jobs = createJobs({ db, machines, onChange: () => calls.push('change') });
  const manager = createOrchestrator({ db, jobs, machines });
  assert.deepEqual((await manager.command({ action: 'health' })).issues, []);
  db.exec("INSERT INTO runs (state, tried, created_at) VALUES ('active', '[]', 0)");
  function add(n, body, model, thread = null) {
    const id = 'a/b#' + n;
    db.prepare("INSERT INTO issues (id, repo, number, data, hash) VALUES (?, 'a/b', ?, ?, 'h')")
      .run(id, n, JSON.stringify({ title: 'Fix', body, prs: [] }));
    db.prepare('INSERT INTO jobs (issue_id, state, auto, created_at, run_id, pick, thread_id) VALUES (?, ?, 1, 0, 1, ?, ?)')
      .run(id, thread ? 'running' : 'queued', model && JSON.stringify({ env: 'pc', account: 'a', model }), thread);
  }
  add(1, '', 'current');
  add(2, '', 'old', 'shared');
  add(3, 'See #2', 'current', 'shared');
  add(4, 'See #2', null);
  const before = jobs.all();
  db.exec('PRAGMA query_only = ON');
  const { issues } = await manager.command({ action: 'health' });
  assert.equal(issues.find(r => r.job === 1).use.environmentId, 'pc');
  const linked = issues.find(r => r.job === 4);
  assert.deepEqual(linked.linkedJobs, [2, 3, 4]);
  assert.match(linked.waitFor, /incompatible/);
  assert.deepEqual(calls, []);
  assert.deepEqual(jobs.all(), before);

  db.exec('PRAGMA query_only = OFF');
  const normal = await manager.command({ action: 'list' });
  assert.equal(jobs.get(1).suggested.env, 'pc');
  assert.equal(jobs.get(2).pick.model, 'current');
  assert.equal(normal.issues.find(r => r.job === 4).joinThread, 'shared');
});
