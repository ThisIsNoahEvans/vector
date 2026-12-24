import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setSettings } from '../lib/db.js';
import { createJobs } from '../lib/jobs.js';
import { createOrchestrator } from '../lib/orchestrator.js';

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
    send(env, id, message) {
      assert.equal(id, 'neon');
      messages.push(message);
    },
  };
  const jobs = createJobs({ db, machines, onChange() {} });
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
  assert.match(messages[0], /64 not started/);
});

test('a failed wake and an approval during delivery both survive until the next pass', async t => {
  const { supervisor, manager, machines, messages, approve } = fixture(t);
  supervisor.status = 'completed';
  await approve(1);
  const send = machines.send;
  machines.send = () => { throw new Error('offline'); };
  t.mock.method(console, 'warn', () => {});
  await manager.supervise();
  assert.ok(manager.active().last_tick < manager.active().last_added);
  machines.send = async (...args) => {
    send(...args);
    await approve(2);
  };
  await manager.supervise();
  machines.send = send;
  await manager.supervise();
  await manager.supervise();
  assert.equal(messages.length, 2);
  assert.match(messages[1], /2 not started/);
});
