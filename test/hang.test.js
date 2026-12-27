import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { run } from '../lib/run.js';
import { createMachines } from '../lib/machines.js';
import { createJobs } from '../lib/jobs.js';
import { observeWorkers } from '../lib/supervision.js';
import { openDb } from '../lib/db.js';

const dir = mkdtempSync(join(tmpdir(), 'triage-hang-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const sh = (script, opts) => run('sh', ['-c', script], { timeout: 500, ...opts });
const alive = (pid) => { try { process.kill(pid, 0); return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return false; } };
const until = async (ok) => { for (let n = 0; n < 100 && !ok(); n++) await sleep(50); assert.ok(ok()); };
const took = async (work) => { const at = performance.now(); await work(); return performance.now() - at; };

test('a read is abandoned at its timeout with everything it started, whatever holds its output open', async () => {
  for (const [name, script] of [['tree', 'echo hi; sleep 8 & echo $! > PID; wait'], ['stubborn', 'trap "" TERM; echo hi; echo $$ > PID; while :; do sleep 0.2; done']]) {
    const file = join(dir, name);
    const ms = await took(() => assert.rejects(sh(script.replace('PID', file)), (e) => e.timedOut && e.stdout === 'hi\n' && /timed out after 0.5s/.test(e.message)));
    assert.ok(ms < 3000, `${name} took ${ms} ms`);
    const pid = Number(readFileSync(file, 'utf8'));
    await until(() => !alive(pid));
  }
});
test('a finished command keeps its result when something it left behind holds the output open', async () => {
  const ms = await took(async () => assert.equal(await sh('sleep 8 & echo done'), 'done\n'));
  assert.ok(ms < 3000);
});
test('a command that changes something is still waited for after its timeout', async () => {
  const file = join(dir, 'finished');
  await assert.rejects(sh(`(sleep 1.5; echo yes > ${file}) & wait`, { mutates: true }), (e) => e.timedOut);
  assert.ok(existsSync(file), 'reported a timeout while the work was still going on');
});

test('a thread that is slow but answers is never reported as out of reach', async (t) => {
  // This t3 answers once the file "answer" exists.
  writeFileSync(join(dir, 't3'), `#!/bin/sh\necho x >> ${dir}/asked\nwhile [ ! -e ${dir}/answer ]; do sleep 0.02; done\necho '{"thread":{"status":"running"},"messages":[]}'\n`); chmodSync(join(dir, 't3'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = dir + delimiter + path; t.after(() => { process.env.PATH = path; });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1e12 });
  const machines = createMachines({ localId: 'pc', onChange() {}, mcp: { connected: () => false } });
  let asked = 0;
  // One read: the thread answers after some seconds, or never. Returns what came back and when.
  const read = async (answers, opts = { quick: true }) => {
    rmSync(join(dir, 'answer'), { force: true });
    let result;
    const done = machines.read('pc', 'x', opts).then((r) => { result = r.thread.status; }, (e) => { result = e.inconclusive ? 'inconclusive' : 'failed'; });
    asked++;
    await until(() => existsSync(join(dir, 'asked')) && readFileSync(join(dir, 'asked'), 'utf8').length === asked * 2);
    for (let s = 0; ; s += 5) {
      if (s === answers) { writeFileSync(join(dir, 'answer'), ''); await done; }
      await new Promise(setImmediate);
      if (result) return `${result} ${s}`;
      assert.ok(s < 100);
      t.mock.timers.tick(5000);
    }
  };
  assert.equal(await read(20), 'running 20');
  assert.equal(await read(40), 'inconclusive 30');
  assert.equal(await read(40), 'running 40');
  assert.equal(await read(40), 'running 40'); // still slow, so nothing is thrown away
  assert.equal(await read(5), 'running 5');
  assert.equal(await read(null), 'inconclusive 30'); // back to the quick limit
  assert.equal(await read(null), 'failed 60');
  assert.equal(await read(null), 'inconclusive 30');
  t.mock.timers.tick(5 * 60_000);
  assert.equal(await read(null), 'failed 60');
  assert.equal(await read(null, {}), 'failed 60'); // launches always use the full time
});

function withJobs(machines, n, runId) {
  const db = openDb(':memory:');
  for (let i = 1; i <= n; i++) {
    db.prepare("INSERT INTO issues (id, repo, number, data, hash) VALUES (?, 'a/b', ?, '{\"prs\":[]}', 'h')").run(`a/b#${i}`, i);
    db.prepare("INSERT INTO jobs (issue_id, state, auto, created_at, started_at, run_id, thread_id) VALUES (?, 'running', 1, 0, 0, ?, ?)").run(`a/b#${i}`, runId, `t${i}`);
  }
  return createJobs({ db, machines, onChange() {}, tellOrchestrator() {} });
}

test('the monitor reads a few threads at once, records them in order and ignores inconclusive reads', async () => {
  let busy = 0, most = 0;
  const machines = { localId: 'pc', recentThreads: async () => new Map(), async read(env, id) {
    most = Math.max(most, ++busy);
    await sleep(id === 't1' ? 80 : 10);
    busy--;
    if (id === 't2') throw Object.assign(new Error('slow'), { inconclusive: true });
    if (id === 't3') throw new Error('offline');
    return { thread: { threadId: id, status: 'running' } };
  } };
  const jobs = withJobs(machines, 9, 1);
  const order = [];
  const set = jobs.set;
  await observeWorkers({ id: 1 }, { ...jobs, set: (id, patch) => { order.push(id); set(id, patch); } }, machines);
  assert.equal(most, 4);
  // Jobs are listed newest first.
  assert.deepEqual(order, [9, 8, 7, 6, 5, 4, 3, 1]);
  const status = Object.fromEntries(jobs.all().map((j) => [j.id, j.worker_status]));
  assert.equal(status[2], null); assert.equal(status[3], 'unreachable'); assert.equal(status[1], 'running');
});

test('an inconclusive check leaves a job alone even when its issue is closed', async (t) => {
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\necho \'{"state":"closed"}\'\n'); chmodSync(join(dir, 'gh'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = dir + delimiter + path; t.after(() => { process.env.PATH = path; });
  let inconclusive = true;
  const jobs = withJobs({ localId: 'pc', async read() { throw Object.assign(new Error('x'), { inconclusive }); } }, 1, null);
  await jobs.supervise();
  assert.equal(jobs.all()[0].state, 'running'); assert.equal(jobs.all()[0].unreachable_since, null);
  inconclusive = false;
  await jobs.supervise();
  assert.equal(jobs.all()[0].state, 'done');
});
