import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setSettings } from '../lib/db.js';
import { createMachines } from '../lib/machines.js';
import { createJobs, scheduleApproval, UNDO_MS } from '../lib/jobs.js';
import { createOrchestrator, orchestratorBrief } from '../lib/orchestrator.js';

test('new and replacement supervisors actively resume workers within owner boundaries', () => {
  for (const replacing of [false, true]) {
    const brief = orchestratorBrief({ cli: 'triage', replacing });
    assert.match(brief, /Resume the same thread with a concrete next step/);
    assert.match(brief, /PR watches, slot waits, pauses and withdrawals/);
    assert.match(brief, /only they can provide/);
  }
});

function fixture(t) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.prepare("INSERT INTO runs (state, thread_id, tried, created_at, last_tick) VALUES ('active', 'neon', '[]', 0, ?)").run(Date.now());
  const supervisor = { threadId: 'neon', status: 'running' };
  const messages = [];
  const machines = {
    localId: 'pc', all: () => [], get: () => null, refresh() {},
    read(env, id) {
      assert.equal(env, 'pc');
      assert.equal(id, 'neon');
      return { thread: supervisor };
    },
    queue(env, id, message) {
      assert.equal(id, 'neon');
      messages.push(message);
    },
  };
  const jobs = createJobs({ db, machines, onChange() {}, tellOrchestrator: async (job, message) => manager.tell(job, message) });
  const makeManager = () => createOrchestrator({ db, machines, jobs, onChange() {} });
  const manager = makeManager();
  async function approve(n, { body = '', repo = 'a/b', pick = null, undo = false } = {}) {
    const key = repo + '#' + n;
    db.prepare("INSERT INTO issues (id, repo, number, data, hash) VALUES (?, ?, ?, ?, 'h')")
      .run(key, repo, n, JSON.stringify({ number: n, title: 'Fix', url: 'issue-' + n, base: 'main', body, prs: [] }));
    await jobs.approve(key, { pick });
    if (!undo) db.prepare('UPDATE jobs SET created_at = 0 WHERE issue_id = ?').run(key);
    await manager.assign();
  }
  return { db, jobs, machines, supervisor, messages, makeManager, manager, approve };
}

test('a burst of separate approvals survives a busy supervisor and a restart as one wake', async t => {
  const { db, jobs, supervisor, manager, messages, makeManager, approve } = fixture(t);
  for (let i = 1; i <= 64; i++) await approve(i);
  await manager.supervise();
  assert.equal(jobs.all().filter(j => j.run_id === 1).length, 64);
  assert.equal(messages.length, 0);

  const restarted = makeManager();
  supervisor.status = 'completed';
  supervisor.pendingRequestCount = 1;
  await restarted.supervise();
  assert.equal(messages.length, 0);
  supervisor.pendingRequestCount = 0;
  setSettings(db, { paused: true });
  await restarted.supervise();
  assert.equal(messages.length, 0);
  setSettings(db, { paused: false });
  await restarted.supervise();
  await restarted.supervise();
  assert.equal(messages.length, 1);
  assert.match(messages[0], /Resume the same thread/);
  assert.match(messages[0], /instead of repeating reminders/);
  assert.match(messages[0], /64 not started/);
});

test('a failed wake and an approval during delivery both survive until the next pass', async t => {
  const { supervisor, manager, machines, messages, approve } = fixture(t);
  supervisor.status = 'completed';
  await approve(1);
  const send = machines.queue;
  machines.queue = () => { throw new Error('offline'); };
  t.mock.method(console, 'warn', () => {});
  await manager.supervise();
  assert.ok(manager.active().last_tick < manager.active().last_added);
  machines.queue = async (...args) => {
    send(...args);
    await approve(2);
  };
  await manager.supervise();
  machines.queue = send;
  await manager.supervise();
  await manager.supervise();
  assert.equal(messages.length, 2);
  assert.match(messages[1], /2 not started/);
});

function withHosts(t) {
  const f = fixture(t);
  const { machines, db } = f;
  const hosts = ['pc', 'remote'].map(id => ({
    id, label: id, os: 'linux', reachable: true, load: { memoryAvailableGb: 20 },
    projects: new Map([['a/b', { projectId: id + '-project', title: 'Test' }]]),
    accounts: [{ id: 'a', label: 'Example', driver: 'claudeAgent',
      models: [{ id: 'claude-opus-5-6', effort: { id: 'effort', values: ['medium', 'high'] } }] }],
  }));
  const launches = [];
  const read = machines.read;
  Object.assign(machines, {
    get: id => hosts.find(h => h.id === id), all: () => hosts,
    start: async options => {
      launches.push(options);
      return { threadId: 'worker-' + options.jobId, link: 'url' };
    },
    read: (env, id) => id === 'neon' ? read(env, id)
      : { thread: { threadId: id, projectId: env + '-project', status: 'running' } },
    threadUrl: () => 'url',
  });
  setSettings(db, { maxRunning: 8, maxPerRepo: 8, machineLimits: { pc: 3, remote: 5 } });
  const handover = () => f.manager.command({ action: 'handover', thread: 'neon' });
  return { ...f, launches, handover };
}

test('existing runs keep one launcher until handover, including across a restart', async t => {
  const { manager, jobs, approve, handover, launches, makeManager } = withHosts(t);
  await approve(1);
  const list = () => manager.command({ action: 'list' });
  assert.equal((await list()).issues[0].startNow, true);
  await manager.supervise();
  assert.equal(launches.length, 0);
  await assert.rejects(manager.command({ action: 'handover', thread: 'other' }), /active supervisor/);
  await handover();
  assert.equal((await list()).launcher, 'triage');
  assert.equal((await list()).issues[0].startNow, false);
  await assert.rejects(manager.command({ action: 'brief', job: 1 }), /automatically/);
  await assert.rejects(manager.command({ action: 'started', job: 1, thread: 'other' }), /automatically/);
  await makeManager().supervise();
  assert.equal(launches.length, 1);
  assert.match(launches[0].prompt, /TRIAGE: WAITING SLOT/);
  assert.doesNotMatch(launches[0].prompt, /t3_thread_send|notifyOnCompletion/);
  assert.match(launches[0].prompt, /Do not send messages to the supervisor/);
  assert.match(launches[0].prompt, /automatic deployment queue/);
  assert.match(launches[0].prompt, /Reserve BLOCKED for an indispensable owner action/);
  assert.equal(jobs.all()[0].thread_id, 'worker-1');
  await approve(2, { body: 'See #1' });
  await manager.supervise();
  assert.equal(launches.length, 1);
  assert.equal((await list()).issues[1].joinThread, 'worker-1');
  const env = jobs.all().find(j => j.id === 1).pick.env;
  await manager.command({ action: 'started', job: 2, thread: 'worker-1', env });
  assert.equal(jobs.roomOn(env).running, 1);
});

test('a busy Neon can oversee a burst of automatic starts within host and worker limits', async t => {
  const { manager, jobs, machines, approve, handover, launches, messages } = withHosts(t);
  await handover();
  for (let n = 1; n <= 64; n++) await approve(n, { body: n === 2 ? 'See #1' : '' });
  const start = machines.start;
  const barrier = Promise.withResolvers();
  let concurrent = 0, peak = 0;
  machines.start = async opts => {
    peak = Math.max(peak, ++concurrent);
    if (concurrent === 4) barrier.resolve();
    await barrier.promise;
    concurrent--;
    return start(opts);
  };
  await Promise.all([manager.supervise(), manager.supervise()]);
  await manager.supervise();
  assert.equal(peak, 4);
  assert.equal(messages.length, 0);
  assert.equal(launches.length, 8);
  assert.equal(new Set(launches.map(l => l.jobId)).size, 8);
  assert.match(launches[0].prompt, /issue-1[\s\S]*issue-2/);
  assert.deepEqual(['pc','remote'].map(id => jobs.roomOn(id).running), [3, 5]);
  assert.equal(jobs.all().filter(j => j.state === 'running').length, 9);
  assert.equal(jobs.all().filter(j => j.state === 'queued').length, 55);
});

test('hold launches on undo, pause, missing oversight, withdrawal and uncertain starts', async t => {
  const { db, jobs, supervisor, machines, manager, approve, launches, handover } = withHosts(t);
  await handover();
  await approve(1, { undo: true });
  await manager.supervise();
  assert.equal(jobs.all()[0].run_id, null);
  db.exec('UPDATE jobs SET created_at=0');
  setSettings(db, { paused: true });
  await manager.supervise();
  setSettings(db, { paused: false });
  supervisor.status = 'waiting';
  await manager.supervise();
  supervisor.status = 'running';
  supervisor.pendingRequestCount = 1;
  await manager.supervise();
  supervisor.pendingRequestCount = 0;
  const describe = jobs.describeGroup;
  jobs.describeGroup = async (...args) => {
    const plan = await describe(...args);
    await jobs.act(1, 'cancel');
    return plan;
  };
  await manager.supervise();
  assert.equal(launches.length, 0);
  assert.equal(jobs.all()[0].state, 'cancelled');
  jobs.describeGroup = describe;
  await approve(2);
  let attempts = 0;
  machines.start = async () => { attempts++; throw new Error('timeout'); };
  await manager.supervise();
  await manager.supervise();
  assert.equal(attempts, 1);
  assert.equal(jobs.all()[0].state, 'needs_you');
  assert.match(jobs.all()[0].detail, /Check T3/);
});

test('shared workers generate one status digest, including idle turns between observations', async t => {
  const { db, jobs, supervisor, machines, manager, approve, handover, messages, makeManager } = withHosts(t);
  await handover();
  await approve(1, { pick: { env: 'remote' } });
  await approve(2, { body: 'See #1' });
  await manager.supervise();
  let pages = 0;
  const worker = { threadId: 'worker-1', status: 'completed', latestRunId: 'turn1' };
  machines.recentThreads = async env => {
    assert.equal(env, 'remote');
    pages++;
    return new Map([[worker.threadId, worker]]);
  };
  db.exec("UPDATE issues SET open = 0 WHERE number = 1");
  await manager.monitor();
  assert.equal(pages, 1);
  await manager.supervise();
  assert.equal(messages.length, 0);
  const restarted = makeManager();
  supervisor.status = 'completed';
  await restarted.supervise();
  assert.equal(messages.length, 1);
  assert.match(messages[0], /Jobs 2, 1 — completed/);
  assert.ok(jobs.all().every(j => j.state === 'running'));
  await restarted.monitor();
  await restarted.supervise();
  assert.equal(messages.length, 1);
  db.exec('UPDATE runs SET last_tick=last_tick-100');
  worker.latestRunId = 'turn2';
  await restarted.monitor();
  await restarted.supervise();
  assert.equal(messages.length, 2);
  await restarted.command({ action: 'ask', job: 1, text: 'Rollout failed' });
  await restarted.supervise();
  assert.equal(jobs.all().find(j => j.id === 1).state, 'needs_you');
});

test('failures wake Neon while normal recovery updates the board quietly', async t => {
  const { db, jobs, supervisor, machines, manager, approve, handover, launches, messages } = withHosts(t);
  await handover();
  await approve(1, { pick: { env: 'remote' } });
  await manager.supervise();
  supervisor.status = 'completed';
  for (const status of ['failed', 'unreachable', 'running']) {
    db.exec('UPDATE runs SET last_tick=last_tick-100, last_added=0');
    machines.recentThreads = async () => {
      if (status === 'unreachable') throw new Error('offline');
      return new Map([['worker-1', { threadId: 'worker-1', status }]]);
    };
    await manager.monitor();
    await manager.supervise();
    assert.equal(jobs.all()[0].worker_status, status);
    if (status !== 'running') assert.match(messages.at(-1), new RegExp('Jobs 1 — ' + status));
  }
  assert.equal(messages.length, 2);
  assert.equal(launches.length, 1);
  assert.equal(jobs.all()[0].state, 'running');
});

test('a late health check cannot overwrite a replacement worker', async t => {
  const { jobs, machines, manager, approve, handover } = withHosts(t);
  await handover();
  await approve(1);
  await manager.supervise();
  machines.recentThreads = async () => {
    jobs.set(1, { thread_id: 'replacement' });
    return new Map([['worker-1', { threadId: 'worker-1', status: 'failed' }]]);
  };
  await manager.monitor();
  assert.equal(jobs.all()[0].worker_status, null);
});

test('the first observation waits for linked machines to be discovered', async t => {
  const { jobs, machines, manager, approve, handover } = withHosts(t);
  await handover();
  await approve(1, { pick: { env: 'remote' } });
  await manager.supervise();
  const host = machines.get('remote');
  host.reachable = false;
  machines.refresh = async () => { host.reachable = true; };
  machines.recentThreads = async () => new Map([['worker-1', { threadId: 'worker-1', status: 'running' }]]);
  await manager.monitor();
  assert.equal(jobs.all()[0].worker_status, 'running');
});

test('recheck a paused or withdrawn group after the fetch and before contacting T3', async t => {
  const { db, jobs, machines, manager, approve, handover } = withHosts(t);
  await handover();
  await approve(1);
  await approve(2, { body: 'See #1' });
  machines.start = async ({ beforeStart }) => {
    assert.equal(beforeStart(), true);
    setSettings(db, { paused: true });
    assert.equal(beforeStart(), false);
    setSettings(db, { paused: false });
    await jobs.act(2, 'cancel');
    assert.equal(beforeStart(), false);
    return null;
  };
  await manager.supervise();
  assert.deepEqual(jobs.all().map(j => [j.state, j.pick?.env]), [['cancelled', 'pc'], ['queued', undefined]]);
});

test('a question raised while dispatching never receives a routine wake', async t => {
  const { supervisor, machines, manager, approve, handover, messages } = withHosts(t);
  await handover();
  await approve(1);
  const start = machines.start;
  supervisor.status = 'completed';
  machines.start = opts => {
    supervisor.pendingRequestCount = 1;
    return start(opts);
  };
  await manager.supervise();
  assert.equal(messages.length, 0);
  supervisor.pendingRequestCount = 0;
  await manager.supervise();
  assert.equal(messages.length, 1);
});

test('the supervised list skips speculative routing when full and still offers live joins', async t => {
  const { manager, machines, approve, handover, db } = withHosts(t);
  setSettings(db, { maxRunning: 1 });
  await handover();
  await approve(1);
  await manager.supervise();
  await approve(2, { body: 'See #1' });
  await approve(3);
  await approve(4, { body: 'See #3' });
  await approve(5);
  const list = async () => (await manager.command({ action: 'list' })).issues;
  const rows = await list();
  assert.equal(rows[1].joinThread, 'worker-1');
  for (const row of rows.slice(2)) {
    assert.equal(row.startNow, false);
    assert.equal(row.use, undefined);
    assert.match(row.waitFor, /already running/);
  }
  setSettings(db, { maxRunning: 3 });
  const open = await list();
  assert.equal(open[1].joinThread, 'worker-1');
  assert.equal(open[2].use.model, machines.get('pc').accounts[0].models[0].id);
  assert.equal(open[2].startNow, false);
  assert.equal(open[4].use.account, 'a');
});

test('one current report per shared worker, with a fresh signal on each new turn', async t => {
  const { manager, machines, jobs, handover, approve } = withHosts(t);
  await handover();
  await approve(1);
  await approve(2, { body: 'See #1' });
  await manager.supervise();
  const thread = { threadId: 'worker-1', latestRunId: 'one', status: 'completed',
    pullRequests: [{ repository: 'a/b', number: 42, state: 'open' }] };
  let reads = 0;
  let text = 'TRIAGE: WAITING serial merge slot for PR 42';
  machines.recentThreads = async () => new Map([[thread.threadId, thread]]);
  machines.read = async () => { reads++; return { thread, text }; };
  const board = async () => (await manager.command({ action: 'board' })).repositories['a/b'];
  await manager.monitor();
  await manager.monitor();
  const rows = await board();
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].jobs, [2, 1]);
  assert.equal(rows[0].status, 'slot request');
  assert.deepEqual(rows[0].prs, [['a/b', 42, 'open', false]]);
  assert.equal(reads, 3); // one observation and a fresh eligibility check on each pass
  thread.latestRunId = 'two';
  text = 'TRIAGE: BLOCKED private question';
  await manager.monitor();
  assert.equal((await board())[0].status, 'blocked');
  assert.doesNotMatch(JSON.stringify(jobs.all()), /private question/);
  thread.latestRunId = 'three';
  text = 'TRIAGE: DONE';
  await manager.monitor();
  assert.equal((await board())[0].status, 'verify outcome');
  assert.ok(jobs.all().every(j => j.state === 'running'));
  thread.settled = true;
  await manager.monitor();
  assert.equal((await board())[0].status, 'settled unfinished');
  jobs.set(1, { state: 'done' });
  jobs.set(2, { state: 'cancelled' });
  assert.equal(await board(), undefined);
});

test('retry missing worker details without repeatedly waking the supervisor', async t => {
  const { manager, machines, jobs, handover, approve } = withHosts(t);
  await handover();
  await approve(1);
  await manager.supervise();
  const thread = { threadId: 'worker-1', latestRunId: 'x', status: 'completed' };
  machines.recentThreads = async () => new Map([[thread.threadId, thread]]);
  machines.read = async () => { throw Error('temporarily offline'); };
  await manager.monitor();
  const before = jobs.all()[0].worker_changed;
  await manager.monitor();
  assert.equal(jobs.all()[0].worker_changed, before);
  machines.read = async () => ({ thread, text: 'TRIAGE: DONE' });
  await manager.monitor();
  assert.equal(jobs.all()[0].worker_status, 'verify outcome');
});

test('the approval timer and periodic checks preserve a question across restart', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const { manager, supervisor, approve, jobs, messages, makeManager } = fixture(t);
  supervisor.status = 'waiting';
  await approve(1, { undo: true });
  let pass;
  scheduleApproval(() => pass = manager.supervise());
  t.mock.timers.tick(UNDO_MS + 100);
  await pass;
  assert.equal(jobs.all()[0].run_id, 1);
  const restarted = makeManager();
  t.mock.timers.tick(21 * 60_000);
  await restarted.supervise();
  assert.match(restarted.active().note, /asked a question/);
  assert.equal(messages.length, 0);
  assert.ok(restarted.active().last_added > restarted.active().last_tick);
  supervisor.status = 'completed';
  await restarted.supervise();
  await restarted.supervise();
  assert.equal(messages.length, 1);
  assert.equal(restarted.active().note, null);
});

test('a question after the final read leaves the wake queued as a separate turn', async t => {
  const { manager, supervisor, approve, machines } = fixture(t);
  supervisor.status = 'completed';
  await approve(1);
  const calls = [];
  machines.queue = createMachines({ localId: 'pc', mcp: {
    async call(name, args) {
      supervisor.pendingRequestCount = 1;
      calls.push({ name, ...args });
      return { delivery: 'queued' };
    },
  } }).queue;
  await manager.supervise();
  await manager.supervise();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { name: 't3_thread_send', threadId: 'neon', mode: 'queue', message: calls[0].message });
  assert.match(calls[0].message, /1 not started/);
});

test('owner replies and withdrawals target their own jobs while Neon has a different question', async t => {
  const { manager, jobs, supervisor, messages, approve, db } = fixture(t);
  await approve(1);
  await approve(2);
  supervisor.pendingRequestCount = 1;
  await manager.command({ action: 'ask', job: 1, text: 'Which colour?' });
  await manager.command({ action: 'ask', job: 2, text: 'Which day?' });
  await jobs.act(1, 'send', 'Green');
  assert.match(messages[0], /job 1 \(a\/b#1\).*Which colour\?.*Green/s);
  assert.equal(jobs.all()[0].state, 'needs_you');
  assert.equal(db.prepare('SELECT job_id FROM answers').get().job_id, 1);
  await jobs.act(2, 'cancel');
  assert.match(messages[1], /withdrew job 2 \(a\/b#2\)/);
  await assert.rejects(jobs.act(2, 'send', 'Friday'), /not waiting/);
  assert.equal(messages.length, 2);
  assert.equal(supervisor.pendingRequestCount, 1);
});

test('a stale run cannot receive a reply and a withdrawal during delivery stays cancelled', async t => {
  const { manager, jobs, machines, approve, db } = fixture(t);
  await approve(1);
  await manager.command({ action: 'ask', job: 1, text: 'Which colour?' });
  jobs.set(1, { run_id: 2 });
  await assert.rejects(jobs.act(1, 'send', 'Green'), /no active supervisor/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM answers').get().n, 0);
  jobs.set(1, { run_id: 1 });
  machines.queue = async () => jobs.set(1, { state: 'cancelled' });
  await jobs.act(1, 'send', 'Green');
  assert.equal(jobs.all()[0].state, 'cancelled');
});

test('a withdrawal while disconnected retries on the same run after restart', async t => {
  const { machines, jobs, messages, approve, makeManager } = fixture(t);
  await approve(1);
  const queue = machines.queue;
  machines.queue = async () => { throw new Error('disconnected'); };
  t.mock.method(console, 'warn', () => {});
  await jobs.act(1, 'cancel');
  assert.equal(jobs.all()[0].state, 'cancelled');
  machines.queue = queue;
  const restarted = makeManager();
  await restarted.supervise();
  await restarted.supervise();
  assert.equal(messages.length, 1);
  assert.match(messages[0], /withdrew job 1/);
});
