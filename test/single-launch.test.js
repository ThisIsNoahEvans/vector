import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, setSettings } from '../lib/db.js';
import { createMachines } from '../lib/machines.js';
import { NUDGE } from '../lib/prompt.js';
import { createJobs } from '../lib/jobs.js';

// A stand-in for GitHub's command line tool, for which every issue is open.
const bin = mkdtempSync(join(tmpdir(), 'triage-gh-'));
after(() => rmSync(bin, { recursive: true, force: true }));
writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho \'{"state":"open"}\'\n', { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;

const MODEL = { account: 'a', model: 'claude-opus-5-6', effort: 'high' };

function setup(t, picks) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const pc = { id: 'pc', label: 'PC', os: 'linux', kind: 'desktop', reachable: true, load: { memoryAvailableGb: 32, diskFreeGb: 99 }, projects: new Map([['a/b', { projectId: 'p', title: 'B', root: '/b' }]]),
    accounts: [{ id: 'a', label: 'A', driver: 'claudeAgent', models: [{ id: MODEL.model, effort: { id: 'effort', values: ['medium', 'high'] } }] }] };
  const started = [];
  const machines = { localId: 'pc', all: () => [pc], get: (id) => (id === 'pc' ? pc : undefined), refresh: async () => {}, threadUrl: () => 'url',
    start: async ({ jobId }) => { started.push(jobId); return { threadId: `t${jobId}`, link: 'url' }; },
    read: async (env, threadId) => ({ thread: { threadId, projectId: 'p', status: 'running' } }) };
  const jobs = createJobs({ db, machines, onChange() {} });
  setSettings(db, { manager: 'single', maxRunning: 9, maxPerRepo: 9, machineLimits: { pc: 1 } });
  picks.forEach((pick, i) => {
    const id = `a/b#${i + 1}`;
    db.prepare("INSERT INTO issues (id, repo, number, data, hash) VALUES (?, 'a/b', ?, ?, 'h')").run(id, i + 1, JSON.stringify({ number: i + 1, title: 'Fix', url: 'u', body: '', base: 'main', prs: [] }));
    db.prepare("INSERT INTO jobs (issue_id, state, pick, auto, created_at) VALUES (?, 'queued', ?, ?, 0)").run(id, JSON.stringify({ ...pick, requiredEnv: 'pc' }), pick.model ? 0 : 1);
  });
  const states = () => jobs.all().map((j) => j.state).reverse();
  const pump = async () => { jobs.pump(); while (states().includes('starting')) await new Promise((r) => setTimeout(r, 5)); };
  return { jobs, started, states, pump, machines, db };
}

for (const [name, pick] of [['its machine', { env: 'pc' }], ['its machine and model', { env: 'pc', ...MODEL }]]) {
  test(`a job pinned to ${name} takes the only place there, and a second one waits for it`, { timeout: 20_000 }, async (t) => {
    const f = setup(t, [pick, pick]);
    await f.pump();
    assert.deepEqual([f.started, f.states()], [[1], ['running', 'queued']]);
    await f.pump();
    assert.deepEqual(f.started, [1]);
    f.jobs.set(1, { state: 'done' });
    await f.pump();
    assert.deepEqual([f.started, f.states()], [[1, 2], ['done', 'running']]);
  });
}

test('a place taken while a pinned job is starting still sends it back to the queue', { timeout: 20_000 }, async (t) => {
  const f = setup(t, [{ env: 'pc' }, { env: 'pc' }]);
  f.jobs.pump();
  f.jobs.set(2, { state: 'running', thread_id: 'other' });
  while (f.states().includes('starting')) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual([f.started, f.states()], [[], ['queued', 'running']]);
});

for (const outcome of ['success', 'timeout']) {
  test(`a slow worker launch holds only its own host until ${outcome === 'success' ? 'confirmation' : 'the pause ends'}`, async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const pick = { env: 'pc', ...MODEL };
    const { db, jobs, machines, states, started } = setup(t, [pick, pick]);
    setSettings(db, { manager: 'single', maxRunning: 9, maxPerRepo: 9, machineLimits: { pc: 5 } });
    const pc = machines.get('pc');
    const other = { ...pc, id: 'other', label: 'Other' };
    machines.all = () => [pc, other];
    machines.get = id => id === 'pc' ? pc : other;
    const reply = Promise.withResolvers();
    const start = machines.start;
    machines.start = async ({ jobId }) => {
      started.push(jobId);
      return reply.promise;
    };
    jobs.set(1, { state: 'starting' });
    const first = jobs.startWorker([jobs.get(1)], pick);
    assert.deepEqual(started, [1]);
    now += 29_999;
    assert.equal(jobs.hold(jobs.get(2), 'pc', jobs.live()), null);
    now++;
    await machines.refresh();
    assert.equal(machines.get('pc').reachable, true);
    assert.match(jobs.hold(jobs.get(2), 'pc', jobs.live()), /launch.*not answering/);
    assert.ok(jobs.roomOn('other').room > 0);
    assert.equal(jobs.roomNow()([jobs.get(2)]), false);
    jobs.pump();
    assert.deepEqual(states(), ['starting', 'queued']);
    assert.deepEqual(started, [1]);
    if (outcome === 'success') {
      reply.resolve({ threadId: 'confirmed', link: 'url' });
      await first;
      assert.deepEqual(states(), ['running', 'queued']);
    } else {
      reply.reject(new DOMException('The operation timed out', 'TimeoutError'));
      await first;
      assert.deepEqual(states(), ['needs_you', 'queued']);
      now += 179_999;
      jobs.pump();
      assert.match(jobs.roomOn('pc').why, /timed out/);
      assert.deepEqual(states(), ['needs_you', 'queued']);
      now++;
    }
    assert.ok(jobs.roomOn('pc').room > 0);
    machines.start = start;
    jobs.set(2, { state: 'starting' });
    await jobs.startWorker([jobs.get(2)], pick);
    assert.deepEqual(started, [1, 2]);
    assert.deepEqual(states(), [outcome === 'success' ? 'running' : 'needs_you', 'running']);
  });
}

function idleWorker(t) {
  const { machines, jobs } = setup(t, [{ env: 'pc' }]);
  jobs.set(1, { state: 'waiting', thread_id: 'worker', idle_since: 0 });
  const worker = { status: 'completed', answer: null };
  machines.read = async () => ({ thread: { status: worker.status } });
  machines.send = async (env, threadId, message) => {
    worker.answer = { env, threadId, message };
  };
  return { machines, jobs, worker };
}

test('a question arriving after the idle read stays open until the owner replies', async t => {
  const { machines, jobs, worker } = idleWorker(t);
  const calls = [];
  machines.queue = createMachines({ localId: 'pc', mcp: {
    async call(name, args) {
      worker.status = 'waiting';
      calls.push({ name, ...args });
      return { delivery: 'queued' };
    },
  } }).queue;
  await jobs.supervise();
  assert.deepEqual(calls, [{ name: 't3_thread_send', threadId: 'worker', message: NUDGE, mode: 'queue' }]);
  assert.equal(jobs.get(1).nudges, 1);
  await jobs.supervise();
  assert.equal(jobs.get(1).state, 'needs_you');
  assert.equal(worker.answer, null);
  await jobs.act(1, 'send', 'Use green');
  assert.deepEqual(worker.answer, { env: 'pc', threadId: 'worker', message: 'Use green' });
  assert.equal(jobs.get(1).nudges, 0);
});

test('an unavailable queue leaves the reminder due without falling back to send', async t => {
  const { machines, jobs, worker } = idleWorker(t);
  machines.queue = async () => { throw new Error('disconnected'); };
  await jobs.supervise();
  assert.equal(worker.answer, null);
  assert.equal(jobs.get(1).nudges, 0);
  assert.equal(jobs.get(1).idle_since, 0);
  const queued = [];
  machines.queue = async (...args) => queued.push(args);
  await jobs.supervise();
  assert.deepEqual(queued, [['pc', 'worker', NUDGE]]);
  assert.equal(jobs.get(1).nudges, 1);
  assert.equal(jobs.get(1).idle_since, null);
});
