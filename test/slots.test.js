import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../lib/db.js';
import { dispatchSlots, finishDeployments } from '../lib/slots.js';

function fixture(t) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const rows = ['a/b', 'A/B', 'a/c'].map((repo, id) => ({ id, issue_id: repo + '#' + id,
    state: 'running', thread_id: String(id), worker_run: 'turn', worker_status: 'slot request', worker_changed: id }));
  const sent = [];
  const jobs = { get: id => rows[id], live: () => rows.filter(j => j.state !== 'done'),
    confirmDone(j, current) { assert.ok(current()); j.state = 'done'; } };
  const machines = {
    read(env, id) {
      const repository = rows[id].issue_id.split('#')[0];
      return { thread: { threadId: id, status: 'waiting', latestRunId: 'turn',
        pullRequests: [{ repository, number: 4, state: 'open', watching: true }] },
        text: 'TRIAGE: WAITING SLOT https://github.com/' + repository + '/pull/4 ' + 'a'.repeat(40) };
    },
    queue(env, id) { sent.push(id); },
  };
  return { db, jobs, machines, enabled: () => true, sent, rows };
}

test('oldest request wins across hosts and restarts until verification', async t => {
  const f = fixture(t);
  f.rows[1].pick = { env: 'remote' };
  await dispatchSlots(f);
  await dispatchSlots(f);
  assert.deepEqual(f.sent, ['0', '2']);
  f.rows[0].worker_status = 'settled unfinished';
  const read = f.machines.read;
  f.machines.read = (env, id) => id !== '0' ? read(env, id) : {
    thread: { threadId: id, latestRunId: 'turn', status: 'completed', settled: true },
    text: 'TRIAGE: DONE VERIFIED https://github.com/a/b/pull/4' };
  await finishDeployments({ ...f, merged: async () => false });
  await dispatchSlots(f);
  assert.equal(f.sent.length, 2);
  await finishDeployments({ ...f, merged: async () => true });
  await dispatchSlots(f);
  assert.deepEqual(f.sent, ['0', '2', '1']);
});

test('respect legacy grants, stale turns, questions and owner pauses', async t => {
  const f = fixture(t);
  f.rows[0].detail = 'Granted sole serial merge slot';
  f.rows[0].worker_status = 'blocked';
  f.rows[2].worker_run = 'stale';
  await dispatchSlots(f);
  f.rows[0].state = 'done';
  f.rows[2].detail = 'Paused at owner request';
  const read = f.machines.read;
  f.machines.read = (...args) => {
    const view = read(...args);
    view.thread.pendingRequestCount = 1;
    return view;
  };
  await dispatchSlots(f);
  assert.deepEqual(f.sent, []);
});

test('a rename and an uncertain delivery cannot free a repository', async t => {
  const f = fixture(t);
  await dispatchSlots(f);
  f.db.exec("UPDATE deployment_locks SET delivery='sending'");
  f.rows[0].issue_id = 'new/name#1';
  f.rows[1].issue_id = 'new/name#2';
  f.rows[0].worker_status = 'blocked';
  await dispatchSlots(f);
  assert.deepEqual(f.sent, ['0', '2']);
});

test('the canonical link survives a stale T3 repository name but must match the PR', async t => {
  const f = fixture(t);
  const read = f.machines.read;
  f.machines.read = (...args) => {
    const view = read(...args);
    const pr = view.thread.pullRequests[0];
    pr.url = 'https://github.com/A/B/pull/4';
    pr.repository = 'old/name';
    return view;
  };
  await dispatchSlots(f);
  assert.deepEqual(f.sent, ['0']);
});

test('an explicit safe surrender unblocks the queue without closing a blocked job', async t => {
  const f = fixture(t);
  await dispatchSlots(f);
  f.rows[0].worker_status = 'blocked';
  const read = f.machines.read;
  const stopped = { thread: { threadId: '0', latestRunId: 'turn', status: 'completed' }, text: 'TRIAGE: BLOCKED access' };
  f.machines.read = (env, id) => id === '0' ? stopped : read(env, id);
  await finishDeployments(f);
  await dispatchSlots(f);
  assert.deepEqual(f.sent, ['0', '2']);
  stopped.text = 'TRIAGE: BLOCKED RELEASED access';
  await finishDeployments(f);
  await dispatchSlots(f);
  assert.deepEqual(f.sent, ['0', '2', '1']);
  assert.equal(f.rows[0].state, 'running');
});
