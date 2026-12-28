import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'triage-refresh-'));
after(() => rmSync(home, { recursive: true, force: true }));
mkdirSync(join(home, 'userdata'));
writeFileSync(join(home, 'userdata/settings.json'), '{}');
const t3 = new DatabaseSync(join(home, 'userdata/statev2.sqlite'));
t3.exec('CREATE TABLE projection_projects (project_id, title, workspace_root, deleted_at)'); t3.close();
process.env.T3CODE_HOME = home; // read when the module loads
const { createMachines, capacity, rankMachines } = await import('../lib/machines.js');
const { createJobs } = await import('../lib/jobs.js');
const { openDb } = await import('../lib/db.js');

const link = (id, over) => ({ environmentId: id, label: id, status: 'reachable', access: 'full-access', ...over });
const providers = [{ canRunChildTask: true, providerInstanceId: 'a', driverKind: 'codex', displayName: 'A', models: [{ id: 'm' }] }];
const project = { id: 'p', title: 'B', workspaceRoot: '/b', repositoryIdentity: { provider: 'github', owner: 'a', name: 'b' } };
const replies = { t3_environment_read: { label: 'far', platform: { os: 'linux' }, machine: { memoryAvailableGb: 32, diskFreeGb: 99 } }, t3_thread_list: { threads: [] }, orchestrator_capabilities: { providers }, t3_project_list: { projects: [project] } };

/** Two linked machines. "bad" has failed one refresh, and each later request to it waits until the test settles it. */
async function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1e12 });
  const f = { links: [link('good'), link('bad')], asked: [], started: [], changes: 0, listed: 0 };
  let settle = () => Promise.reject(new Error('timeout'));
  const machines = f.machines = createMachines({ localId: 'pc', onChange() { f.changes++; }, mcp: { connected: () => true, async call(name, args) {
    if (name === 't3_environment_links') { f.listed++; return { links: f.links }; }
    if (name === 't3_thread_launch') { f.started.push(args.environmentId); return { threadId: 'w' }; }
    if (args.environmentId === 'bad') { f.asked.push(name); await settle(); }
    return replies[name];
  } } });
  f.bad = () => machines.get('bad');
  f.times = (name) => f.asked.filter((x) => x === name).length;
  const flush = f.flush = async () => { for (let n = 0; n < 50; n++) await new Promise(setImmediate); };
  // Run a refresh, letting time pass if it is still waiting after everything else is done. Returns the seconds it took.
  f.refresh = async (opts, limit = 5) => {
    const at = Date.now();
    const { listed } = f;
    let over = false;
    const done = machines.refresh(opts).then(() => { over = true; });
    while (!over && f.listed === listed) await new Promise(setImmediate); // it reads real files first
    for (await flush(); !over && Date.now() - at < limit * 1000; await flush()) t.mock.timers.tick(500);
    return over ? (await done, (Date.now() - at) / 1000) : null;
  };
  f.later = () => t.mock.timers.tick(46_000); // past the gap between light refreshes
  await f.refresh({ full: true });
  assert.equal(machines.get('good').reachable, true); assert.equal(f.bad().reachable, false);
  f.hold = () => { let ok, no; const p = new Promise((a, b) => { ok = a; no = b; }); p.catch(() => {}); settle = () => p; return { answer: async () => { ok(); await flush(); }, fail: async () => { no(new Error('timeout')); await flush(); } }; };
  f.asked.length = 0;
  f.later();
  return f;
}

test('a machine that is still down holds a refresh up for two seconds, and one that was up is waited for', async (t) => {
  const f = await fixture(t);
  f.hold();
  assert.equal(await f.refresh(), 2);
  f.later();
  f.bad().reachable = true;
  assert.equal(await f.refresh(), null);
});

test('a reply that arrives after a newer refresh started counts once, by the newest link', async (t) => {
  const f = await fixture(t);
  const first = f.hold();
  await f.refresh(); f.later();
  assert.equal(await f.refresh(), 2);
  assert.equal(f.times('t3_environment_read'), 1); // joined, not asked twice
  const before = f.changes;
  await first.answer();
  assert.equal(f.bad().reachable, true); assert.ok(f.changes > before);

  // The link was cut while the reply was on its way.
  f.bad().reachable = false;
  const second = f.hold();
  f.later(); await f.refresh(); f.later();
  f.links = [link('good'), link('bad', { access: 'read-only' })];
  await f.refresh();
  await second.answer();
  assert.equal(f.bad().reachable, false); assert.match(f.bad().error, /read-only/);
});

test('a late failure leaves the machine marked as not answering and is asked again', async (t) => {
  const f = await fixture(t);
  const first = f.hold();
  await f.refresh();
  await first.fail();
  assert.equal(f.bad().reachable, false); assert.equal(f.bad().asking, null);
  await f.hold().answer(); f.later();
  assert.equal(await f.refresh(), 0);
  assert.equal(f.bad().reachable, true);
});

test('a machine removed or linked again meanwhile is not touched by the old reply', async (t) => {
  const f = await fixture(t);
  const old = f.hold();
  await f.refresh(); f.later();
  const gone = f.bad();
  f.links = [link('good')];
  await f.refresh(); f.later();
  assert.equal(f.bad(), undefined);
  f.links = [link('good'), link('bad')];
  const fresh = f.hold();
  const again = f.refresh(undefined, 1);
  while (!f.bad()) await new Promise(setImmediate);
  assert.notEqual(f.bad(), gone);
  await old.answer();
  assert.equal(gone.reachable, true); assert.notEqual(f.bad().reachable, true); // still waiting for its own reply
  await fresh.answer(); await again; await f.flush();
  assert.equal(f.bad().reachable, true); assert.equal(f.bad().projects.size, 1);
});

test('details asked for during a light request are fetched by the next refresh', async (t) => {
  const f = await fixture(t);
  await f.hold().answer(); await f.refresh();
  assert.equal(f.bad().reachable, true); assert.equal(f.times('t3_project_list'), 1);
  f.bad().reachable = false; f.later();
  const light = f.hold();
  await f.refresh();
  assert.equal(f.times('t3_project_list'), 1);
  assert.equal(await f.refresh({ full: true }), null); // Recalculate waits for the reply
  await light.answer();
  assert.equal(f.times('t3_project_list'), 1);
  f.later(); await f.refresh();
  assert.equal(f.times('t3_project_list'), 2); assert.equal(f.bad().reachable, true);
  f.later(); await f.refresh();
  assert.equal(f.times('t3_project_list'), 2);
});

test('nothing is sent to a machine still marked as not answering, even as its reply comes in', async (t) => {
  const f = await fixture(t);
  const db = openDb(':memory:');
  db.prepare("INSERT INTO issues (id, repo, number, data, hash) VALUES ('a/b#1', 'a/b', 1, '{\"title\":\"x\",\"prs\":[],\"base\":\"main\"}', 'h')").run();
  db.prepare("INSERT INTO jobs (issue_id, state, auto, created_at) VALUES ('a/b#1', 'starting', 1, 0)").run();
  const jobs = createJobs({ db, machines: f.machines, onChange() {}, tellOrchestrator() {} });
  const reply = f.hold();
  await f.refresh();
  const m = f.bad();
  assert.ok(m.asking);
  assert.equal(capacity(m).room, 0);
  assert.equal(rankMachines([m], { repo: 'a/b' })[0].ok, false);
  await jobs.startWorker(jobs.all(), { env: 'bad', account: 'a', model: 'm' });
  assert.deepEqual(f.started, []); assert.equal(jobs.all()[0].state, 'needs_you');
  // Everything needed to choose this machine is in place at the moment it is marked as answering.
  let seen;
  Object.defineProperty(m, 'reachable', { configurable: true, get: () => false, set(v) { if (v) seen = [m.projects.size, m.providers.length, m.load.memoryAvailableGb]; } });
  await reply.answer();
  assert.deepEqual(seen, [1, 1, 32]);
});

test('a caller that acts on a machine being out of reach waits for its reply, even between refreshes', async (t) => {
  const f = await fixture(t);
  const reply = f.hold();
  await f.refresh();
  assert.equal(await f.refresh(), 0); // too soon to ask again, so nothing to wait for
  let done = false;
  const patient = f.machines.refresh({ patient: true }).then(() => { done = true; });
  await f.flush();
  assert.equal(done, false);
  await reply.answer(); await patient;
  assert.equal(f.bad().reachable, true);
});

test('a name learned from a redirect follows its project to a new title and folder', async (t) => {
  const f = await fixture(t);
  const projects = () => f.machines.get('good').projects;
  projects().set('a/renamed', projects().get('a/b')); // as a sync does when GitHub answers with another name
  const was = replies.t3_project_list;
  t.after(() => { replies.t3_project_list = was; });
  replies.t3_project_list = { projects: [{ ...project, title: 'Moved', workspaceRoot: '/moved' }] };
  await f.refresh({ full: true });
  assert.deepEqual([...projects()].map(([name, p]) => [name, p.title, p.root]), [['a/b', 'Moved', '/moved'], ['a/renamed', 'Moved', '/moved']]);
});
