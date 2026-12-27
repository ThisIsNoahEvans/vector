import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setSettings } from '../lib/db.js';
import { createJobs } from '../lib/jobs.js';
import { createOrchestrator } from '../lib/orchestrator.js';

const MODEL = 'claude-opus-5-6';
const REPOS = ['a/one', 'a/two', 'b/three', 'b/four'];
const host = (id, extra = {}) => ({ id, label: id, os: 'linux', reachable: true, load: { memoryAvailableGb: 60 },
  accounts: [{ id: 'acc', driver: 'claudeAgent', label: 'Example', models: [{ id: MODEL, effort: { id: 'effort', values: ['high'], default: 'high' } }] }],
  projects: new Map(REPOS.map((r) => [r, { projectId: `p-${r}`, title: r, root: '/x' }])), ...extra });

function setup(t, hosts) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.prepare("INSERT INTO runs (state, thread_id, tried, created_at, last_tick, last_added, dispatch) VALUES ('active', 'neon', '[]', 0, ?, 0, 1)").run(Date.now());
  const machines = {
    localId: 'pc', all: () => hosts, get: (id) => hosts.find((h) => h.id === id), threadUrl: () => 'url', async refresh() {}, async queue() {},
    async read(env, id) { return { thread: { threadId: id, status: 'running', projectId: id.split('|')[1] } }; },
    async start({ project, jobId, beforeStart }) { return beforeStart() ? { threadId: `w${jobId}|${project.projectId}`, link: 'url' } : null; },
  };
  const jobs = createJobs({ db, machines, onChange() {}, tellOrchestrator: async () => {} });
  const manager = createOrchestrator({ db, jobs, machines, onChange() {} });
  let n = 0;
  const add = ({ repo = REPOS[0], state = 'queued', env = null, thread = null, os = 'any', run = 1, started = 1, ended = null } = {}) => {
    const id = `${repo}#${++n}`;
    db.prepare("INSERT INTO issues (id, repo, number, data, hash) VALUES (?, ?, ?, ?, 'h')").run(id, repo, n, JSON.stringify({ appOs: os, number: n, title: 'Fix', url: 'u', base: 'main', body: '', prs: [] }));
    const pick = state === 'queued' && !env ? null : JSON.stringify({ env, account: 'acc', model: MODEL, effort: 'high' });
    return Number(db.prepare('INSERT INTO jobs (issue_id, state, pick, auto, created_at, started_at, thread_id, run_id, ended_at) VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?)')
      .run(id, state, pick, started, thread, run, ended).lastInsertRowid);
  };
  return { db, jobs, machines, manager, add };
}

/** The decision as it was first written: every job ever, and every rule worked out again for each job and machine. */
const before = ({ jobs, machines }, queued) => queued.some((j) => machines.all().some((m) => (!j.pick?.env || j.pick.env === m.id)
  && m.projects.has(j.issue_id.split('#')[0]) && !jobs.hold(j, m.id, jobs.all())));

test('one thread shared by jobs in two projects takes a place in both, but only one of the total', (t) => {
  const f = setup(t, [host('pc')]);
  setSettings(f.db, { maxRunning: 2, maxPerRepo: 1 });
  f.add({ repo: 'a/one', state: 'running', env: 'pc', thread: 'shared' });
  f.add({ repo: 'a/two', state: 'running', env: 'pc', thread: 'shared' });
  for (const repo of ['a/one', 'a/two', 'b/three']) f.add({ repo });
  const queued = f.jobs.live().filter((j) => j.state === 'queued');
  assert.deepEqual(Object.fromEntries(queued.map((j) => [j.issue_id.split('#')[0], f.jobs.anyRoom([j])])), { 'a/one': false, 'a/two': false, 'b/three': true });
  for (const j of queued) assert.equal(f.jobs.anyRoom([j]), before(f, [j]));
});

test('room decisions match the original rules for random jobs, limits and machines', (t) => {
  let seed = 7;
  const r = (k) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % k; };
  const seen = { true: 0, false: 0 };
  for (let round = 0; round < 300; round++) {
    const hosts = ['pc', 'two', 'three'].slice(0, 1 + r(3)).map((id) => host(id, { reachable: r(5) > 0, os: r(3) ? 'linux' : 'macos',
      load: { memoryAvailableGb: r(4) ? 60 : 3, cpuUsedPercent: r(6) ? 10 : 99, pressure: r(5) ? {} : { cpu: 'elevated' } },
      projects: new Map(REPOS.filter(() => r(5) > 0).map((x) => [x, { projectId: x }])) }));
    const f = setup(t, hosts);
    setSettings(f.db, { maxRunning: 1 + r(6), maxPerRepo: 1 + r(3), paused: !r(12), machineLimits: r(2) ? { pc: 1 + r(3) } : {} });
    const env = () => ['pc', 'two', 'three', 'gone'][r(4)];
    for (let i = r(9); i > 0; i--) f.add({ repo: REPOS[r(4)], state: ['starting', 'running', 'waiting', 'needs_you', 'done', 'cancelled'][r(6)], env: env(), thread: r(5) ? `t${r(4)}` : null, started: r(2) ? Date.now() : 1 });
    for (let i = 1 + r(6); i > 0; i--) f.add({ repo: REPOS[r(4)], env: r(3) ? null : env(), os: r(4) ? 'any' : 'macos' });
    const queued = f.jobs.all().filter((j) => j.state === 'queued');
    const room = f.jobs.roomNow();
    for (const set of [queued, ...queued.map((j) => [j])]) {
      const want = before(f, set);
      seen[want]++;
      assert.equal(f.jobs.anyRoom(set), want, `round ${round}`);
      assert.equal(room(set), want, `round ${round}, shared reading`);
    }
  }
  assert.ok(seen.true > 100 && seen.false > 100, JSON.stringify(seen));
});

test('narrow reads give the same rows, in the same order, as filtering every job', (t) => {
  const f = setup(t, [host('pc')]);
  const now = Date.now();
  const states = ['queued', 'starting', 'running', 'waiting', 'needs_you', 'done', 'cancelled'];
  for (let i = 0; i < 60; i++) f.add({ repo: REPOS[i % 4], state: states[(i * 5) % 7], env: 'pc', thread: `t${i % 9}`, run: [1, 2, null][i % 3], ended: i % 2 ? now - i * 36e5 : null });
  const all = f.jobs.all();
  const done = (j) => ['done', 'cancelled'].includes(j.state);
  assert.deepEqual(f.jobs.live(), all.filter((j) => !done(j)));
  for (const run of [1, 2, 3]) assert.deepEqual(f.jobs.ofRun(run), all.filter((j) => j.run_id === run));
  assert.deepEqual(f.jobs.liveOrEndedSince(now - 864e5), all.filter((j) => !done(j) || (j.ended_at ?? 0) > now - 864e5));
  for (const id of [1, 30, 60, 0, 61, 1.5, NaN, '1', null, undefined]) assert.deepEqual(f.jobs.get(id), all.find((j) => j.id === id));
});

/** Runs a launch pass, checking every limit against the database each time a worker is requested. */
async function launch(f, { maxRunning, maxPerRepo, limit }, during = async () => {}) {
  const started = [];
  const start = f.machines.start;
  f.machines.start = async (o) => {
    const out = await start(o);
    if (!out) return out;
    started.push(o.jobId);
    const busy = f.jobs.all().filter((j) => ['starting', 'running', 'waiting'].includes(j.state));
    assert.ok(busy.length <= maxRunning, `${busy.length} running`);
    for (const list of Map.groupBy(busy, (j) => j.issue_id.split('#')[0]).values()) assert.ok(list.length <= maxPerRepo);
    assert.ok(busy.filter((j) => j.pick.env === 'pc').length <= limit);
    await during(o, started);
    return out;
  };
  await f.manager.supervise();
  return started;
}

test('a launch pass never exceeds the total, project or machine limit', async (t) => {
  for (const limits of [{ maxRunning: 3, maxPerRepo: 9, limit: 9 }, { maxRunning: 9, maxPerRepo: 1, limit: 9 }, { maxRunning: 9, maxPerRepo: 9, limit: 2 }]) {
    const f = setup(t, [host('pc')]);
    setSettings(f.db, { maxRunning: limits.maxRunning, maxPerRepo: limits.maxPerRepo, machineLimits: { pc: limits.limit } });
    for (let i = 0; i < 16; i++) f.add({ repo: REPOS[i % 4], env: 'pc' });
    const started = await launch(f, limits, () => new Promise((r) => setTimeout(r, 2)));
    assert.equal(started.length, Math.min(limits.maxRunning, limits.limit, limits.maxPerRepo * 4));
  }
});

test('places taken while a launch is awaited are seen by the rest of the pass', async (t) => {
  const f = setup(t, [host('pc')]);
  const limits = { maxRunning: 6, maxPerRepo: 9, limit: 9 };
  setSettings(f.db, { maxRunning: 6, maxPerRepo: 9, machineLimits: { pc: 9 } });
  for (let i = 0; i < 12; i++) f.add({ repo: REPOS[i % 4], env: 'pc' });
  // Two workers from elsewhere appear while the fourth launch is out, leaving no place for a fifth.
  const started = await launch(f, limits, async (o, sent) => {
    if (sent.length === 4) for (const thread of ['x', 'y']) f.add({ state: 'running', env: 'pc', thread });
    await new Promise((r) => setTimeout(r, 5));
  });
  assert.equal(started.length, 4);
});

test('a limit lowered or a pause set while a launch is awaited stops the rest of the pass', async (t) => {
  for (const patch of [{ maxRunning: 4 }, { paused: true }, { machineLimits: { pc: 4 } }]) {
    const f = setup(t, [host('pc')]);
    setSettings(f.db, { maxRunning: 9, maxPerRepo: 9, machineLimits: { pc: 9 } });
    for (let i = 0; i < 12; i++) f.add({ repo: REPOS[i % 4], env: 'pc' });
    const started = await launch(f, { maxRunning: 9, maxPerRepo: 9, limit: 9 }, async (o, sent) => {
      if (sent.length === 4) setSettings(f.db, patch);
      await new Promise((r) => setTimeout(r, 5));
    });
    assert.equal(started.length, 4, JSON.stringify(patch));
  }
});

test('a place freed while a launch is awaited is used in the same pass', async (t) => {
  const f = setup(t, [host('pc')]);
  setSettings(f.db, { maxRunning: 9, maxPerRepo: 1 });
  for (let i = 0; i < 4; i++) f.add({ repo: REPOS[i], env: 'pc' });
  f.add({ repo: 'a/two', env: 'pc' }); // blocked by the second job until that launch fails
  const start = f.machines.start;
  f.machines.start = async (o) => { if (o.jobId === 2) throw new Error('no'); await new Promise((r) => setTimeout(r, 5)); return start(o); };
  await f.manager.supervise();
  assert.deepEqual(f.jobs.all().reverse().map((j) => j.state), ['running', 'needs_you', 'running', 'running', 'running']);
});

test('a project that was full when the pass began is used once a worker there finishes', async (t) => {
  const f = setup(t, [host('pc')]);
  setSettings(f.db, { maxRunning: 9, maxPerRepo: 2 });
  const running = ['x', 'y'].map((thread) => f.add({ repo: 'a/one', state: 'running', env: 'pc', thread }));
  for (const repo of ['a/two', 'a/two', 'b/three', 'b/three', 'a/one']) f.add({ repo, env: 'pc' });
  const started = await launch(f, { maxRunning: 9, maxPerRepo: 2, limit: 9 }, async (o, sent) => {
    if (sent.length === 1) f.jobs.set(running[0], { state: 'done', ended_at: Date.now() });
    await new Promise((r) => setTimeout(r, 5));
  });
  assert.deepEqual(started, [3, 4, 5, 6, 7]);
});

test('nothing is sent to an unreachable machine, and other machines still take work', async (t) => {
  const f = setup(t, [host('pc'), host('away', { reachable: false })]);
  setSettings(f.db, { maxRunning: 9, maxPerRepo: 9 });
  f.add({ env: 'away' });
  f.add({ env: 'pc' });
  assert.equal(f.jobs.anyRoom([f.jobs.get(1)]), false);
  await f.manager.supervise();
  assert.deepEqual([f.jobs.get(1).state, f.jobs.get(2).state], ['queued', 'running']);
});

test('scheduling and supervision never read finished jobs outside the run', async (t) => {
  const f = setup(t, [host('pc')]);
  for (let i = 0; i < 50; i++) f.add({ state: 'done', env: 'pc', thread: `old${i}`, run: null, ended: 1 });
  f.add({ state: 'running', env: 'pc', thread: 'w|p' });
  for (let i = 0; i < 5; i++) f.add({ repo: REPOS[i % 4], env: 'pc' });
  f.machines.recentThreads = async () => new Map();
  const statement = Object.getPrototypeOf(f.db.prepare('SELECT 1'));
  const { all, get } = statement;
  t.after(() => Object.assign(statement, { all, get }));
  let old = 0;
  const count = (rows) => { old += rows.filter((j) => j?.thread_id?.startsWith('old')).length; };
  statement.all = function (...a) { const rows = all.apply(this, a); count(rows); return rows; };
  statement.get = function (...a) { const row = get.apply(this, a); count([row]); return row; };
  await f.manager.supervise();
  await f.manager.monitor();
  await f.manager.command({ action: 'list' });
  f.jobs.pump();
  await f.jobs.supervise();
  assert.equal(old, 0);
});

test('approvals join a run together or not at all, and a failure is retried on the next pass', async (t) => {
  const f = setup(t, [host('pc')]);
  for (let i = 0; i < 5; i++) f.add({ run: null });
  f.db.exec("CREATE TRIGGER fail BEFORE UPDATE OF run_id ON jobs WHEN NEW.id = 3 BEGIN SELECT RAISE(ABORT, 'disk trouble'); END");
  await assert.rejects(f.manager.assign(), /disk trouble/);
  assert.equal(f.db.isTransaction, false);
  assert.equal(f.jobs.ofRun(1).length, 0);
  assert.equal(f.manager.active().last_added, 0);
  f.db.exec('DROP TRIGGER fail');
  await f.manager.assign();
  assert.equal(f.jobs.ofRun(1).length, 5);
  assert.ok(f.manager.active().last_added > 0);
});
