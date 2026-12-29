import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nextStep, pickAccount } from '../lib/orchestrator.js';
import { createJobs } from '../lib/jobs.js';
import { createNotifier } from '../lib/notify.js';
import { createGrok } from '../lib/grok.js';
import { openDb } from '../lib/db.js';

const now = 10 * 3600_000;
const step = (run, status, states, over = {}) => nextStep({ run: { thread_id: 't', starts: 1, last_tick: now, ...run }, status, jobs: states.map((state) => ({ state, ended_at: now, ...over })), now });

test('the orchestrator is started, replaced on failure, and given up on after four tries', () => {
  assert.equal(step({ thread_id: null, starts: 0 }, null, ['queued']), 'start');
  assert.equal(step({}, 'failed', ['running']), 'start');
  assert.equal(step({ starts: 4 }, 'failed', ['running']), 'give_up');
  assert.equal(step({}, 'interrupted', ['running']), 'stopped');
  assert.equal(step({ thread_id: null }, null, ['cancelled']), 'finish');
});
test('it is woken every twenty minutes while there is work, but not to stare at unanswered questions', () => {
  const late = { last_tick: now - 21 * 60_000 };
  assert.equal(step({}, 'completed', ['running']), 'wait');
  assert.equal(step(late, 'completed', ['running', 'needs_you']), 'tick');
  assert.equal(step(late, 'running', ['running']), 'wait');
  assert.equal(step({ ...late, report_at: 5 }, 'completed', ['needs_you']), 'wait');
  assert.equal(step(late, 'completed', ['needs_you']), 'tick');
});
test('a run finishes once everything is done and reported, or an hour later without a report', () => {
  assert.equal(step({ report_at: 9, last_added: 5 }, 'completed', ['done']), 'finish');
  assert.equal(step({ report_at: 4, last_added: 5 }, 'completed', ['done']), 'wait');
  assert.equal(step({}, 'completed', ['done'], { ended_at: now - 61 * 60_000 }), 'finish');
});
test('the account with most room runs it, skipping ones that failed', () => {
  const a = (id, used, model = 'gemini-pro-orchestrator-neon') => ({ id, driver: 'antigravity', models: [{ id: model }], sessionUsedPct: 0, weeklyUsedPct: used });
  const accs = [a('x', 40), a('y', 5), a('z', 0, 'gemini-4-hydrogen')];
  assert.equal(pickAccount(accs).id, 'y'); assert.equal(pickAccount(accs, ['y']).id, 'x');
  assert.equal(pickAccount([a('full', 95)]), null);
});

test('a question reaches Grok once, is retried after a failure, and only an answer goes back', async (t) => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO issues (id, repo, number, data, hash) VALUES ('a/b#1', 'a/b', 1, ?, 'h')").run(JSON.stringify({ title: 'Fix it', url: 'https://github.com/a/b/issues/1', prs: [] }));
  db.prepare("INSERT INTO jobs (issue_id, state, auto, created_at, run_id) VALUES ('a/b#1', 'running', 1, 0, 1)").run();
  const told = [];
  const jobs = createJobs({ db, machines: { localId: 'pc', get: () => null, threadUrl: () => 'u' }, onChange() {}, tellOrchestrator: async (job, m) => { told.push(m); } });
  const got = []; let code = 500;
  const srv = http.createServer(async (q, r) => { let b = ''; for await (const c of q) b += c; got.push([q.headers.authorization, JSON.parse(b)]); r.writeHead(code); r.end(); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => srv.close());
  const dir = mkdtempSync(join(tmpdir(), 'triage-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tokenFile = join(dir, 'token'); writeFileSync(tokenFile, 'secret\n');
  const notifier = createNotifier({ db, jobs, publicUrl: () => 'https://t.example', onChange() {}, url: `http://127.0.0.1:${srv.address().port}`, tokenFile });
  const grok = createGrok({ db, jobs, notifier });
  const tool = (name, args) => grok.rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).then((r) => r.result);

  assert.match((await tool('answer', { job: 1, message: 'yes' })).content[0].text, /not waiting/);
  jobs.set(1, { state: 'needs_you', detail: 'Blue or green?' });
  await notifier.flush(); assert.match(notifier.status().error, /500/);
  code = 200;
  await notifier.flush(); await notifier.flush();
  assert.equal(got.length, 2); assert.equal(got[1][0], 'Bearer secret');
  assert.equal(got[1][1].questions[0].question, 'Blue or green?');
  assert.equal(JSON.stringify(got[1][1]).includes('secret'), false);
  jobs.set(1, { detail: 'Blue, green or red?', state: 'needs_you' }); // a changed question is a new message
  await notifier.flush(); assert.equal(got.length, 3);

  assert.equal(JSON.parse((await tool('waiting', {})).content[0].text).questions.length, 1);
  await assert.rejects(grok.answer({ job: true, message: 'no' }), /job number/);
  assert.equal((await tool('answer', { job: 1, message: 'Green' })).isError, undefined);
  assert.match(told[0], /Blue, green or red\?[\s\S]*They said: Green/);
  assert.equal(jobs.all()[0].state, 'queued');
  jobs.set(1, { state: 'needs_you', detail: 'Log says Bearer sample-value' });
  notifier.record([{ key: 'disk', category: 'storage', title: 'Full', body: 'Bearer sample-value', at: Date.now() }], []);
  await notifier.flush();
  assert.equal(got.at(-1)[1].type, 'host_alerts');
  assert.equal(got.at(-1)[1].events[0].detail, '[redacted]');
  assert.doesNotMatch(JSON.stringify(got), /sample-value/);
  assert.doesNotMatch((await tool('waiting', {})).content[0].text, /sample-value/);
  assert.equal((await grok.rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'constructor' } })).error.code, -32602);
  assert.equal(await grok.rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});
test('an idle orchestrator is woken sooner when a queued issue could start', () => {
  const at = (ready) => nextStep({ run: { thread_id: 't', starts: 1, last_tick: now - 11 * 60_000 }, status: 'completed', jobs: [{ state: 'queued' }], now, ready });
  assert.equal(at(true), 'tick'); assert.equal(at(false), 'wait');
});
