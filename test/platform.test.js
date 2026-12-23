import test from 'node:test';
import assert from 'node:assert/strict';
import { appPlatform, requiredOs } from '../lib/platform.js';
import { createJobs } from '../lib/jobs.js';
import { openDb } from '../lib/db.js';

test('native project metadata constrains generic issues, portable work stays portable', () => {
  const appOs = appPlatform('a/b', { root: { entries: [{ name: 'Example.xcodeproj' }] } });
  assert.equal(requiredOs('a/b', { appOs, title: 'Fix login' }, { needs_os: 'any' }), 'macos');
  assert.equal(requiredOs('a/example-windows', {}, null), 'windows');
  assert.equal(appPlatform('a/b', { description: 'Deploy Windows devices for schools' }), 'windows');
  assert.equal(requiredOs('a/b', { title: 'Fix the iOS app' }), 'macos');
  assert.equal(requiredOs('a/b', { labels: ['Windows'] }), 'windows');
  assert.equal(requiredOs('a/b', { title: 'Close stale windows' }), 'any');
  assert.equal(requiredOs('a/b', {}, { needs_os: 'windows' }), 'windows');
});

test('a queued Mac issue waits and rejects incompatible manual picks and registrations', async () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO issues (id, repo, number, data, hash) VALUES ('a/b#1', 'a/b', 1, ?, 'h')")
    .run(JSON.stringify({ title: 'Fix login', appOs: 'macos', prs: [] }));
  const pc = { id: 'pc', os: 'windows', reachable: true, projects: new Map([['a/b', {}]]), accounts: [{}] };
  const hosts = [pc];
  const machines = { all: () => hosts, get: (id) => hosts.find((m) => m.id === id) };
  const jobs = createJobs({ db, machines, onChange() {} });
  await assert.rejects(jobs.approve('a/b#1', { pick: { env: 'pc' } }), /requires macOS/);
  await jobs.approve('a/b#1', {});
  const [job] = jobs.all();
  assert.equal(jobs.anyRoom([job]), false);
  const plan = await jobs.describe(job);
  assert.equal(plan.startNow, false);
  assert.match(plan.waitFor, /macos/);
  assert.throws(() => jobs.registerThread(job, { thread: 't', env: 'pc' }), /requires macOS/);
  hosts.push({ ...pc, id: 'mac', os: 'macos' });
  assert.equal(jobs.anyRoom([job]), true);
  db.close();
});
